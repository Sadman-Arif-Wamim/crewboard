import { describe, expect, it } from 'vitest';
import { pingDatabase, type Pingable } from './pool.ts';

interface FakeClient {
  readonly queries: string[];
  readonly releases: (Error | boolean | undefined)[];
}

/** A pool whose connection and query each settle when the test says so. */
function aControllablePool() {
  const client: FakeClient = { queries: [], releases: [] };
  let connect: { resolve: () => void; reject: (error: Error) => void } | undefined;
  let query: { resolve: () => void; reject: (error: Error) => void } | undefined;
  const pool: Pingable = {
    connect: () =>
      new Promise((resolve, reject) => {
        connect = {
          resolve: () => {
            resolve({
              query: (sql) => {
                client.queries.push(sql);
                return new Promise<unknown>((resolveQuery, rejectQuery) => {
                  query = {
                    resolve: () => {
                      resolveQuery(undefined);
                    },
                    reject: rejectQuery,
                  };
                });
              },
              release: (destroy) => {
                client.releases.push(destroy);
              },
              on: () => undefined,
              off: () => undefined,
            });
          },
          reject,
        };
      }),
  };
  return {
    pool,
    client,
    connect: () => connect,
    query: () => query,
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('pingDatabase', () => {
  it('runs SELECT 1 and returns the connection to the pool', async () => {
    const fake = aControllablePool();
    const ping = pingDatabase(fake.pool, new AbortController().signal);
    await settle();
    fake.connect()?.resolve();
    await settle();
    fake.query()?.resolve();
    await expect(ping).resolves.toBeUndefined();
    expect(fake.client.queries).toEqual(['SELECT 1']);
    expect(fake.client.releases).toEqual([undefined]);
  });

  it('rejects at once when the signal is already aborted', async () => {
    const fake = aControllablePool();
    const controller = new AbortController();
    controller.abort(new Error('already aborted'));
    await expect(pingDatabase(fake.pool, controller.signal)).rejects.toThrow('already aborted');
    expect(fake.connect()).toBeUndefined();
  });

  it('rejects when the connection fails', async () => {
    const fake = aControllablePool();
    const ping = pingDatabase(fake.pool, new AbortController().signal);
    await settle();
    fake.connect()?.reject(new Error('connection refused'));
    await expect(ping).rejects.toThrow('connection refused');
  });

  it('destroys the connection when the query fails', async () => {
    const fake = aControllablePool();
    const ping = pingDatabase(fake.pool, new AbortController().signal);
    await settle();
    fake.connect()?.resolve();
    await settle();
    fake.query()?.reject(new Error('query failed'));
    await expect(ping).rejects.toThrow('query failed');
    expect(fake.client.releases).toEqual([true]);
  });

  it('rejects on abort while connecting, and returns a late connection to the pool', async () => {
    const fake = aControllablePool();
    const controller = new AbortController();
    const ping = pingDatabase(fake.pool, controller.signal);
    await settle();
    controller.abort(new Error('timed out'));
    await expect(ping).rejects.toThrow('timed out');
    fake.connect()?.resolve();
    await settle();
    expect(fake.client.releases).toEqual([undefined]);
  });

  it('rejects on abort during the query and destroys the connection', async () => {
    const fake = aControllablePool();
    const controller = new AbortController();
    const ping = pingDatabase(fake.pool, controller.signal);
    await settle();
    fake.connect()?.resolve();
    await settle();
    controller.abort(new Error('timed out'));
    await expect(ping).rejects.toThrow('timed out');
    expect(fake.client.releases).toEqual([true]);
  });

  it('uses a generic error when the abort reason is not an Error', async () => {
    const fake = aControllablePool();
    const controller = new AbortController();
    const ping = pingDatabase(fake.pool, controller.signal);
    await settle();
    controller.abort('no reason object');
    await expect(ping).rejects.toThrow('The query was aborted.');
  });
});
