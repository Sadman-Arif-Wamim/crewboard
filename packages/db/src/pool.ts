import pg from 'pg';
import { watchConnectionErrors, type ConnectionEvents } from './connection-errors.ts';

/** A pool of Postgres connections. */
export type DatabasePool = pg.Pool;

/** How to reach Postgres and how many connections to keep. */
export interface PoolOptions {
  /** A `postgres://` URL. It contains a password: never log it. */
  readonly connectionString: string;
  /** Shown in `pg_stat_activity`, so operators can tell processes apart. */
  readonly applicationName: string;
  readonly maxConnections?: number;
  /** How long to wait for a new connection before failing. */
  readonly connectTimeoutMs?: number;
  /** How long an unused connection stays open. */
  readonly idleTimeoutMs?: number;
  /**
   * Called when an idle connection fails, for example because Postgres restarted. Without a
   * listener, pg would crash the process on such an error.
   */
  readonly onIdleConnectionError: (error: Error) => void;
}

/** Creates a connection pool. Connections are opened lazily, on first use. */
export function createPool(options: PoolOptions): DatabasePool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    application_name: options.applicationName,
    max: options.maxConnections ?? 10,
    connectionTimeoutMillis: options.connectTimeoutMs ?? 5_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
  });
  pool.on('error', options.onIdleConnectionError);
  return pool;
}

/** The part of a pool `pingDatabase` and `queryOnce` need. */
export interface Pingable {
  connect(): Promise<
    ConnectionEvents & {
      query(sql: string, values?: unknown[]): Promise<unknown>;
      /** Returns the connection to the pool, or closes it when given an error or `true`. */
      release(destroy?: Error | boolean): void;
    }
  >;
}

/**
 * Checks that Postgres accepts a connection with the pool's credentials and answers a query.
 * Rejects if it does not, or when `signal` aborts first; an aborted check never leaves a
 * connection checked out.
 */
export async function pingDatabase(pool: Pingable, signal: AbortSignal): Promise<void> {
  await queryOnce(pool, 'SELECT 1', signal);
}

/**
 * Runs one query on a connection of its own and returns pg's result. Rejects if
 * the query fails, or when `signal` aborts first; an aborted query never leaves a connection
 * checked out, and a connection whose query may still be running is destroyed, not reused.
 */
export async function queryOnce(
  pool: Pingable,
  sql: string,
  signal: AbortSignal,
  values?: readonly unknown[],
): Promise<unknown> {
  signal.throwIfAborted();
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('The query was aborted.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // A rejection after the race below is decided must not surface as unhandled.
  aborted.catch(() => undefined);

  try {
    const connecting = pool.connect();
    let client: Awaited<typeof connecting>;
    try {
      client = await Promise.race([connecting, aborted]);
    } catch (error) {
      // If the connection arrives after the abort, hand it straight back to the pool.
      void connecting.then(
        (late) => {
          late.release();
        },
        () => undefined,
      );
      throw error;
    }

    const watch = watchConnectionErrors(client);
    let result: unknown;
    try {
      result = await Promise.race([
        values === undefined ? client.query(sql) : client.query(sql, [...values]),
        aborted,
      ]);
    } catch (error) {
      // The query may still be running on this connection, so destroy it instead of reusing it.
      watch.stop();
      client.release(true);
      throw error;
    }
    watch.stop();
    client.release(watch.error());
    return result;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
