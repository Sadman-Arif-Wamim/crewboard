import type { OrgId } from '@crewboard/kernel';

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
export interface TransactionClient {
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
  const { signal } = options;
  const statementTimeoutMs = options.statementTimeoutMs ?? 5_000;
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs <= 0) {
    throw new RangeError(
      `Expected a positive integer statement timeout, got ${String(statementTimeoutMs)}.`,
    );
  }
  signal.throwIfAborted();
  const client = await pool.connect();

  // An object, not a `let`: the abort listener changes it, which narrowing cannot see.
  const connection = { released: false };
  const release = (destroy?: Error): void => {
    if (!connection.released) {
      connection.released = true;
      client.release(destroy);
    }
  };
  // Closing the connection is the only way to stop a statement that is already running; Postgres
  // rolls back the transaction when its connection goes away.
  const onAbort = (): void => {
    release(new Error('The transaction was aborted.'));
  };
  signal.addEventListener('abort', onAbort, { once: true });

  // Safe: the symbol-keyed brand exists only in the type, so outside code cannot forge one.
  const transaction = { orgId } as OrgTransaction;
  let open = true;
  runners.set(transaction, {
    query: async (text, values) => {
      if (!open) {
        throw new Error('The transaction has already ended.');
      }
      return client.query(text, [...values]);
    },
  });

  try {
    signal.throwIfAborted();
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query(
      "SELECT set_config('crewboard.org_id', $1, true), set_config('statement_timeout', $2, true)",
      [orgId, `${String(statementTimeoutMs)}ms`],
    );
    const result = await work(transaction);
    signal.throwIfAborted();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (!connection.released) {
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
    runners.delete(transaction);
    signal.removeEventListener('abort', onAbort);
    release();
  }
}
