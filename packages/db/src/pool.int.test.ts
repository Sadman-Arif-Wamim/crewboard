import { afterEach, describe, expect, it } from 'vitest';
import { createPool, pingDatabase, type DatabasePool } from './pool.ts';

// Runs against the Compose stack. CI sets CREWBOARD_DATABASE_URL to its placeholder credentials.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
if (databaseUrl === undefined) {
  throw new Error('Set CREWBOARD_DATABASE_URL to run the database integration tests.');
}

const pools: DatabasePool[] = [];

function aPool(connectionString: string): DatabasePool {
  const pool = createPool({
    connectionString,
    applicationName: 'crewboard-db-test',
    connectTimeoutMs: 3_000,
    onIdleConnectionError: () => undefined,
  });
  pools.push(pool);
  return pool;
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

describe('pingDatabase against Postgres', () => {
  it('succeeds with the right credentials', async () => {
    await expect(
      pingDatabase(aPool(databaseUrl), AbortSignal.timeout(5_000)),
    ).resolves.toBeUndefined();
  });

  it('fails with a wrong password', async () => {
    const url = new URL(databaseUrl);
    url.password = 'not-the-password';
    await expect(pingDatabase(aPool(url.href), AbortSignal.timeout(5_000))).rejects.toThrow();
  });
});
