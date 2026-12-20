import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { ok, type Result } from '@crewboard/kernel';
import { watchConnectionErrors } from '../connection-errors.ts';
import { booleanField, integerField, stringField } from '../rows.ts';
import type { TransactionClient, TransactionPool } from '../transaction.ts';
import {
  parseMigrationFiles,
  pendingMigrations,
  type InvalidMigrationFiles,
  type Migration,
  type MigrationDrift,
  type MigrationFile,
} from './plan.ts';

/** The migrations that ship with this package. */
export const migrationsDirectory = new URL('../../migrations/', import.meta.url);

export interface MigrateOptions {
  /** Connects as the role that owns the schema, never as the application's role. */
  readonly pool: TransactionPool;
  /** Aborting stops at once; the migration in progress rolls back. */
  readonly signal: AbortSignal;
  /** Where the `.sql` files are. Defaults to this package's `migrations/` folder. */
  readonly directory?: URL;
  /**
   * How long one statement may wait for a lock held by running application traffic before the
   * migration fails, rather than queueing that traffic behind it. Defaults to 5 seconds.
   */
  readonly lockTimeoutMs?: number;
}

/** Any Postgres session may hold this; it keeps two runners from migrating at once. */
const advisoryLockKey = 4_207_314_852;

/** How long to wait between attempts to take the advisory lock. */
const lockRetryMs = 100;

/**
 * Takes the advisory lock by trying, never by waiting. A session waiting for the lock holds an
 * open transaction, which a `CREATE INDEX CONCURRENTLY` in the runner that holds the lock would
 * wait for in turn: the two would deadlock.
 */
async function takeAdvisoryLock(client: TransactionClient, signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const result = await client.query('SELECT pg_try_advisory_lock($1) AS taken', [
      advisoryLockKey,
    ]);
    if (booleanField(result.rows[0], 'taken')) {
      return;
    }
    await sleep(lockRetryMs, undefined, { signal });
  }
}

const indexStateSql = `
  SELECT index.indisvalid AS is_valid
  FROM pg_catalog.pg_class AS relation
  JOIN pg_catalog.pg_index AS index ON index.indexrelid = relation.oid
  JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
  WHERE relation.relname = $1 AND namespace.nspname = 'public'`;

/**
 * Runs a `.no-transaction.sql` migration. A build that failed or was cut short leaves an invalid
 * index under the migration's name, which is dropped so the build can start again. A valid one
 * that no record accounts for is not the runner's to drop: it may be something else.
 */
async function applyOutsideTransaction(
  client: TransactionClient,
  migration: Migration,
  indexName: string,
): Promise<void> {
  const state = await client.query(indexStateSql, [indexName]);
  if (state.rows[0] !== undefined) {
    if (booleanField(state.rows[0], 'is_valid')) {
      throw new Error(
        `The index ${indexName} already exists but migration ${String(migration.version).padStart(4, '0')} is not recorded. If an earlier run built it, drop it and run again.`,
      );
    }
    await client.query(`DROP INDEX CONCURRENTLY public."${indexName}"`);
  }
  // Waiting for older transactions, which the build does, blocks no one; a lock timeout would
  // only fail it and leave an invalid index behind.
  await client.query("SET lock_timeout = '0'");
  await client.query(migration.sql);
}

async function readMigrationFiles(directory: URL): Promise<readonly MigrationFile[]> {
  const names = (await readdir(directory)).filter((name) => name.endsWith('.sql'));
  return Promise.all(
    names.map(async (fileName) => ({
      fileName,
      sql: await readFile(new URL(fileName, directory), 'utf8'),
    })),
  );
}

/**
 * Applies the migrations that have not run yet, in order, each in its own transaction, and
 * records each in `schema_migrations`. Returns the migrations it applied. Refuses to apply
 * anything if the files are invalid or a recorded migration is missing or changed.
 */
export async function migrate(
  options: MigrateOptions,
): Promise<Result<readonly Migration[], InvalidMigrationFiles | MigrationDrift>> {
  const { signal } = options;
  const lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new RangeError(`Expected a positive integer lock timeout, got ${String(lockTimeoutMs)}.`);
  }
  signal.throwIfAborted();
  const migrations = parseMigrationFiles(
    await readMigrationFiles(options.directory ?? migrationsDirectory),
  );
  if (!migrations.ok) {
    return migrations;
  }

  const client = await options.pool.connect();
  // Closing below discards the connection anyway; this only keeps a failure from crashing.
  const watch = watchConnectionErrors(client);
  // The connection is always closed at the end, never returned to the pool: that frees the
  // advisory lock and drops the session's lock_timeout on every path, including errors.
  let closed = false;
  const close = (): void => {
    if (!closed) {
      closed = true;
      watch.stop();
      client.release(true);
    }
  };
  // Closing also stops a running statement and rolls back its transaction.
  signal.addEventListener('abort', close, { once: true });

  try {
    signal.throwIfAborted();
    await takeAdvisoryLock(client, signal);
    await client.query(`SET lock_timeout = '${String(lockTimeoutMs)}ms'`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version integer PRIMARY KEY,
        name text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const recorded = await client.query('SELECT version, checksum FROM schema_migrations');
    const pending = pendingMigrations(
      migrations.value,
      recorded.rows.map((row: unknown) => ({
        version: integerField(row, 'version'),
        checksum: stringField(row, 'checksum'),
      })),
    );
    if (!pending.ok) {
      return pending;
    }

    for (const migration of pending.value) {
      const record = [migration.version, migration.name, migration.checksum];
      const recordSql =
        'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)';
      try {
        if (migration.outsideTransaction === undefined) {
          await client.query('BEGIN');
          // Sent without parameters, so a file may hold many statements.
          await client.query(migration.sql);
          await client.query(recordSql, record);
          await client.query('COMMIT');
        } else {
          await applyOutsideTransaction(client, migration, migration.outsideTransaction.indexName);
          await client.query(recordSql, record);
          await client.query(`SET lock_timeout = '${String(lockTimeoutMs)}ms'`);
        }
      } catch (error) {
        // Closing the connection below rolls the transaction back.
        throw new Error(
          `Migration ${String(migration.version).padStart(4, '0')}_${migration.name} failed.`,
          { cause: error },
        );
      }
    }
    return ok(pending.value);
  } catch (error) {
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('The migration was aborted.');
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
