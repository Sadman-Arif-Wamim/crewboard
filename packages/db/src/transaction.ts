import type { InviteTokenHash } from '@crewboard/domain';
import type { OrgId, UserId } from '@crewboard/kernel';
import { watchConnectionErrors, type ConnectionEvents } from './connection-errors.ts';

declare const orgTransaction: unique symbol;

/**
 * A database transaction acting for one organization: row-level security shows it only that
 * organization's rows. It is opaque outside this package, so SQL stays in `packages/db` and the
 * event store remains the only way to append events. Valid only inside `withOrgTransaction`.
 */
export interface OrgTransaction {
  readonly orgId: OrgId;
  readonly [orgTransaction]: true;
}

/** What `packages/db` itself runs inside an `OrgTransaction`. */
export interface QueryRunner {
  query(text: string, values: readonly unknown[]): Promise<{ readonly rows: readonly unknown[] }>;
}

const runners = new WeakMap<OrgTransaction, QueryRunner>();

/** For this package's adapters: the queries of a transaction that is still open. */
export function queryRunnerOf(transaction: OrgTransaction): QueryRunner {
  const runner = runners.get(transaction);
  if (runner === undefined) {
    throw new Error('This OrgTransaction was not created by withOrgTransaction.');
  }
  return runner;
}

/** The part of a pooled connection `withOrgTransaction` and `migrate` use. */
export interface TransactionClient extends ConnectionEvents {
  query(text: string, values?: unknown[]): Promise<{ readonly rows: unknown[] }>;
  /** Returns the connection to the pool, or closes it when given an error or `true`. */
  release(destroy?: Error | boolean): void;
}

/** The part of a pool `withOrgTransaction` and `migrate` need; a `DatabasePool` fits. */
export interface TransactionPool {
  connect(): Promise<TransactionClient>;
}

export interface OrgTransactionOptions {
  /** Aborting rolls the transaction back and closes its connection. */
  readonly signal: AbortSignal;
  /** The longest any one statement may run. Defaults to 5 seconds. */
  readonly statementTimeoutMs?: number;
  /**
   * `read-write` (the default) is READ COMMITTED. `snapshot` is REPEATABLE READ, READ ONLY: every
   * statement sees the database as of the first one, so several reads agree with each other.
   */
  readonly access?: TransactionAccess;
}

export type TransactionAccess = 'read-write' | 'snapshot';

const beginStatements = {
  'read-write': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  snapshot: 'BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY',
} as const satisfies Record<TransactionAccess, string>;

/** The `set_config` statement a transaction starts with, and its values. */
interface TransactionSettings {
  readonly sql: string;
  readonly values: readonly string[];
}

/**
 * Runs `work` in a transaction that begins with `settings`, then commits; rolls back if `work`
 * throws or `signal` aborts. `work` receives the transaction's queries, which fail once it ends.
 */
async function runTransaction<T>(
  pool: TransactionPool,
  settings: (statementTimeout: string) => TransactionSettings,
  work: (runner: QueryRunner) => Promise<T>,
  options: OrgTransactionOptions,
): Promise<T> {
  const { signal } = options;
  const statementTimeoutMs = options.statementTimeoutMs ?? 5_000;
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs <= 0) {
    throw new RangeError(
      `Expected a positive integer statement timeout, got ${String(statementTimeoutMs)}.`,
    );
  }
  signal.throwIfAborted();
  const client = await pool.connect();
  const watch = watchConnectionErrors(client);

  // An object, not a `let`: the abort listener changes it, which narrowing cannot see.
  const connection = { released: false };
  const release = (destroy?: Error): void => {
    if (!connection.released) {
      connection.released = true;
      watch.stop();
      // A connection that emitted an error is dead: the pool must discard it, never reuse it.
      client.release(destroy ?? watch.error());
    }
  };
  // Closing the connection is the only way to stop a statement that is already running; Postgres
  // rolls back the transaction when its connection goes away.
  const onAbort = (): void => {
    release(new Error('The transaction was aborted.'));
  };
  signal.addEventListener('abort', onAbort, { once: true });

  let open = true;
  const runner: QueryRunner = {
    query: async (text, values) => {
      if (!open) {
        throw new Error('The transaction has already ended.');
      }
      return client.query(text, [...values]);
    },
  };

  try {
    signal.throwIfAborted();
    await client.query(beginStatements[options.access ?? 'read-write']);
    const start = settings(`${String(statementTimeoutMs)}ms`);
    await client.query(start.sql, [...start.values]);
    const result = await work(runner);
    signal.throwIfAborted();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    // A dead connection cannot roll back; Postgres does that itself once the session ends.
    if (!connection.released && watch.error() === undefined) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        release(rollbackError instanceof Error ? rollbackError : new Error('ROLLBACK failed.'));
      }
    }
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('The transaction was aborted.');
    }
    throw error;
  } finally {
    open = false;
    signal.removeEventListener('abort', onAbort);
    release();
  }
}

/**
 * Runs `work` in a transaction acting for `orgId`, then commits; rolls back if `work` throws or
 * `signal` aborts. The organization is set with `set_config(..., true)`, so it ends with the
 * transaction and never leaks to the next user of the pooled connection.
 */
export async function withOrgTransaction<T>(
  pool: TransactionPool,
  orgId: OrgId,
  work: (transaction: OrgTransaction) => Promise<T>,
  options: OrgTransactionOptions,
): Promise<T> {
  // Safe: the symbol-keyed brand exists only in the type, so outside code cannot forge one.
  const transaction = { orgId } as OrgTransaction;
  try {
    return await runTransaction(
      pool,
      (statementTimeout) => ({
        sql: "SELECT set_config('crewboard.org_id', $1, true), set_config('statement_timeout', $2, true)",
        values: [orgId, statementTimeout],
      }),
      (runner) => {
        runners.set(transaction, runner);
        return work(transaction);
      },
      options,
    );
  } finally {
    runners.delete(transaction);
  }
}

/**
 * Runs `work` in a transaction that acts for no organization, so row-level security hides every
 * organization's rows, except those that policies show to `userId`, such as the person's own
 * memberships. For tables scoped to a person rather than an organization, and only inside
 * `packages/db`.
 */
export async function withUserTransaction<T>(
  pool: TransactionPool,
  userId: UserId | undefined,
  work: (runner: QueryRunner) => Promise<T>,
  options: OrgTransactionOptions,
): Promise<T> {
  return runTransaction(
    pool,
    (statementTimeout) => ({
      sql: "SELECT set_config('crewboard.user_id', $1, true), set_config('statement_timeout', $2, true)",
      values: [userId ?? '', statementTimeout],
    }),
    work,
    options,
  );
}

/**
 * Runs `work` in a read-only transaction that acts for no organization, but for whoever has the link
 * with this token hash: policies show it that one invite, and the organization it is for. With a
 * `userId` it also shows what `withUserTransaction` shows that person.
 */
export async function withInviteTransaction<T>(
  pool: TransactionPool,
  as: { readonly tokenHash: InviteTokenHash; readonly userId: UserId | undefined },
  work: (runner: QueryRunner) => Promise<T>,
  options: Omit<OrgTransactionOptions, 'access'>,
): Promise<T> {
  return runTransaction(
    pool,
    (statementTimeout) => ({
      sql: `SELECT set_config('crewboard.invite_token_hash', $1, true),
        set_config('crewboard.user_id', $2, true), set_config('statement_timeout', $3, true)`,
      values: [Buffer.from(as.tokenHash).toString('hex'), as.userId ?? '', statementTimeout],
    }),
    work,
    { ...options, access: 'snapshot' },
  );
}
