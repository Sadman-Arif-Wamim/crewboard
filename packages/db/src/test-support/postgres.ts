// Real Postgres for integration tests, started with Testcontainers: this package's, and those of
// apps whose tests need a database of their own (through @crewboard/db/testing).
import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { migrate } from '../migrations/runner.ts';
import { createPool, type DatabasePool } from '../pool.ts';

/** Placeholder credentials, valid only inside a throwaway test container. */
const ownerPassword = 'example-owner-password';
const appPassword = 'example-app-password';
const workerPassword = 'example-worker-password';

/** How long starting the container may take, for `beforeAll`. */
export const startupTimeoutMs = 180_000;

/** The Postgres image of the Compose stack, so tests and development run the same build. */
async function composePostgresImage(): Promise<string> {
  const compose = await readFile(
    new URL('../../../../deploy/compose/compose.yaml', import.meta.url),
    'utf8',
  );
  const image = /^\s*image:\s*(postgres:\S+)\s*$/m.exec(compose)?.[1];
  if (image === undefined) {
    throw new Error('deploy/compose/compose.yaml has no postgres image.');
  }
  return image;
}

export interface TestPostgres {
  /** A superuser that owns the schema, as the migration runner connects in production. */
  readonly owner: DatabasePool;
  /** The application's role, crewboard_app, which row-level security applies to. */
  readonly app: DatabasePool;
  /**
   * The worker's role, crewboard_worker: crewboard_app's privileges and the retention function
   * besides (ADR 0042).
   */
  readonly worker: DatabasePool;
  /** crewboard_worker's connection string, which a worker process connects with. */
  readonly workerUrl: string;
  /** crewboard_app's connection string, for connections outside a pool. */
  readonly appUrl: string;
  /** The superuser's connection string, for a process that must be refused as one. */
  readonly ownerUrl: string;
  /** Another pool as crewboard_app, with room for `maxConnections` at once. */
  appPool(maxConnections: number): DatabasePool;
  /** A new empty database on the same server, reached as its owner. */
  createDatabase(name: string): Promise<DatabasePool>;
  stop(): Promise<void>;
}

function urlFor(
  container: StartedPostgreSqlContainer,
  user: string,
  password: string,
  database: string,
): string {
  const url = new URL(container.getConnectionUri());
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  return url.href;
}

/**
 * Starts Postgres, applies every migration as the owner, and lets crewboard_app log in with a
 * placeholder password, as deploy/compose/postgres/init does for the Compose stack.
 */
export async function startMigratedPostgres(): Promise<TestPostgres> {
  const container = await new PostgreSqlContainer(await composePostgresImage())
    .withDatabase('crewboard')
    .withUsername('crewboard_owner')
    .withPassword(ownerPassword)
    .start();

  const pools: DatabasePool[] = [];
  const pool = (connectionString: string, maxConnections = 10): DatabasePool => {
    const created = createPool({
      connectionString,
      applicationName: 'crewboard-db-test',
      maxConnections,
      connectTimeoutMs: 10_000,
      onIdleConnectionError: () => undefined,
    });
    pools.push(created);
    return created;
  };

  const ownerUrl = urlFor(container, 'crewboard_owner', ownerPassword, 'crewboard');
  const owner = pool(ownerUrl);
  const migrated = await migrate({ pool: owner, signal: AbortSignal.timeout(60_000) });
  if (!migrated.ok) {
    throw new Error(migrated.error.message);
  }
  await owner.query(`ALTER ROLE crewboard_app LOGIN PASSWORD '${appPassword}'`);
  await owner.query(`ALTER ROLE crewboard_worker LOGIN PASSWORD '${workerPassword}'`);
  const appUrl = urlFor(container, 'crewboard_app', appPassword, 'crewboard');
  const workerUrl = urlFor(container, 'crewboard_worker', workerPassword, 'crewboard');

  return {
    owner,
    app: pool(appUrl),
    worker: pool(workerUrl),
    appUrl,
    workerUrl,
    ownerUrl,
    appPool: (maxConnections) => pool(appUrl, maxConnections),
    createDatabase: async (name) => {
      if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
        throw new Error(`Not a plain database name: ${name}`);
      }
      await owner.query(`CREATE DATABASE ${name}`);
      return pool(urlFor(container, 'crewboard_owner', ownerPassword, name));
    },
    stop: async () => {
      await Promise.all(pools.map((created) => created.end()));
      await container.stop();
    },
  };
}
