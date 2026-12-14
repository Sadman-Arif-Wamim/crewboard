import { EventEmitter } from 'node:events';
import { OrgId, UserId } from '@crewboard/kernel';
import { describe, expect, it } from 'vitest';
import {
  queryRunnerOf,
  withOrgTransaction,
  withUserTransaction,
  type OrgTransaction,
  type TransactionClient,
  type TransactionPool,
} from './transaction.ts';

const parsedOrgId = OrgId.parse('01936d8a-0000-7000-8000-000000000001');
if (!parsedOrgId.ok) {
  throw new Error('Invalid test organization ID.');
}
const orgId = parsedOrgId.value;

interface Recorded {
  readonly statements: string[];
  readonly values: (unknown[] | undefined)[];
  readonly releases: (Error | boolean | undefined)[];
}

/**
 * A pool with one connection that records what it runs; `failOn` makes a statement fail.
 * `failConnection` makes the connection emit `error` as pg does when it dies, after which every
 * statement fails; with no listener, the emit throws, as an uncaught exception would.
 */
function aRecordingPool(options: { readonly failOn?: string; readonly hangOn?: string } = {}) {
  const recorded: Recorded = { statements: [], values: [], releases: [] };
  const events = new EventEmitter();
  let dead = false;
  const client: TransactionClient = {
    query: (text, values) => {
      recorded.statements.push(text);
      recorded.values.push(values);
      if (dead) {
        return Promise.reject(new Error('Client has encountered a connection error'));
      }
      if (options.failOn !== undefined && text.startsWith(options.failOn)) {
        return Promise.reject(new Error(`${options.failOn} failed`));
      }
      if (options.hangOn !== undefined && text.startsWith(options.hangOn)) {
        return new Promise(() => undefined);
      }
      return Promise.resolve({ rows: [] });
    },
    release: (destroy) => {
      recorded.releases.push(destroy);
    },
    on: (event, listener) => events.on(event, listener),
    off: (event, listener) => events.off(event, listener),
  };
  const pool: TransactionPool = { connect: () => Promise.resolve(client) };
  const failConnection = (error: Error): void => {
    dead = true;
    events.emit('error', error);
  };
  const errorListeners = (): number => events.listenerCount('error');
  return { pool, recorded, failConnection, errorListeners };
}

const signal = (): AbortSignal => new AbortController().signal;

describe('withOrgTransaction', () => {
  it('sets the organization and a statement timeout for the transaction, then commits', async () => {
    const { pool, recorded } = aRecordingPool();
    const result = await withOrgTransaction(
      pool,
      orgId,
      async (transaction) => {
        expect(transaction.orgId).toBe(orgId);
        await queryRunnerOf(transaction).query('SELECT 42', []);
        return 'done';
      },
      { signal: signal(), statementTimeoutMs: 1_500 },
    );
    expect(result).toBe('done');
    expect(recorded.statements).toEqual([
      'BEGIN ISOLATION LEVEL READ COMMITTED',
      "SELECT set_config('crewboard.org_id', $1, true), set_config('statement_timeout', $2, true)",
      'SELECT 42',
      'COMMIT',
    ]);
    expect(recorded.values[1]).toEqual([orgId, '1500ms']);
    expect(recorded.releases).toEqual([undefined]);
  });

  it('survives its connection dying, and releases it with the error so the pool discards it', async () => {
    const { pool, recorded, failConnection, errorListeners } = aRecordingPool();
    const terminated = new Error('terminating connection due to administrator command');

    await expect(
      withOrgTransaction(
        pool,
        orgId,
        async (transaction) => {
          expect(errorListeners()).toBe(1);
          failConnection(terminated);
          await queryRunnerOf(transaction).query('SELECT 42', []);
        },
        { signal: signal() },
      ),
    ).rejects.toThrow('Client has encountered a connection error');

    expect(recorded.releases).toEqual([terminated]);
    expect(recorded.statements).not.toContain('ROLLBACK');
    expect(errorListeners()).toBe(0);
  });

  it('runs a snapshot as a read-only repeatable read', async () => {
    const { pool, recorded } = aRecordingPool();
    await withOrgTransaction(pool, orgId, () => Promise.resolve(), {
      signal: signal(),
      access: 'snapshot',
    });
    expect(recorded.statements[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  });

  it('defaults to a 5 second statement timeout', async () => {
    const { pool, recorded } = aRecordingPool();
    await withOrgTransaction(pool, orgId, () => Promise.resolve(), { signal: signal() });
    expect(recorded.values[1]).toEqual([orgId, '5000ms']);
  });

  it('rolls back and rethrows when the work throws', async () => {
    const { pool, recorded } = aRecordingPool();
    await expect(
      withOrgTransaction(pool, orgId, () => Promise.reject(new Error('boom')), {
        signal: signal(),
      }),
    ).rejects.toThrow('boom');
    expect(recorded.statements.at(-1)).toBe('ROLLBACK');
    expect(recorded.releases).toEqual([undefined]);
  });

  it('closes the connection instead of reusing it when ROLLBACK fails', async () => {
    const { pool, recorded } = aRecordingPool({ failOn: 'ROLLBACK' });
    await expect(
      withOrgTransaction(pool, orgId, () => Promise.reject(new Error('boom')), {
        signal: signal(),
      }),
    ).rejects.toThrow('boom');
    expect(recorded.releases).toHaveLength(1);
    expect(recorded.releases[0]).toBeInstanceOf(Error);
  });

  it('closes the connection and rejects with the reason when aborted mid-statement', async () => {
    const { pool, recorded } = aRecordingPool({ hangOn: 'SELECT pg_sleep' });
    const controller = new AbortController();
    const running = withOrgTransaction(
      pool,
      orgId,
      (transaction) => queryRunnerOf(transaction).query('SELECT pg_sleep(60)', []),
      { signal: controller.signal },
    );
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort(new Error('client went away'));
    // The fake never settles the statement, so the work only ends if closing ends it; a real
    // connection rejects its pending statement when closed. Detach it to observe the release.
    void running.catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(recorded.releases).toHaveLength(1);
    expect(recorded.releases[0]).toBeInstanceOf(Error);
    expect(recorded.statements).not.toContain('COMMIT');
  });

  it('does not commit when aborted after the work finished', async () => {
    const { pool, recorded } = aRecordingPool();
    const controller = new AbortController();
    await expect(
      withOrgTransaction(
        pool,
        orgId,
        () => {
          controller.abort(new Error('too late'));
          return Promise.resolve();
        },
        { signal: controller.signal },
      ),
    ).rejects.toThrow('too late');
    expect(recorded.statements).not.toContain('COMMIT');
    expect(recorded.releases).toHaveLength(1);
  });

  it('refuses to start when already aborted', async () => {
    const { pool, recorded } = aRecordingPool();
    const controller = new AbortController();
    controller.abort(new Error('already aborted'));
    await expect(
      withOrgTransaction(pool, orgId, () => Promise.resolve(), { signal: controller.signal }),
    ).rejects.toThrow('already aborted');
    expect(recorded.statements).toEqual([]);
  });

  it('refuses a statement timeout that is not a positive integer', async () => {
    const { pool } = aRecordingPool();
    await expect(
      withOrgTransaction(pool, orgId, () => Promise.resolve(), {
        signal: signal(),
        statementTimeoutMs: 0,
      }),
    ).rejects.toThrow(RangeError);
  });

  it('makes the transaction unusable once it has ended', async () => {
    const { pool } = aRecordingPool();
    let leaked: OrgTransaction | undefined;
    await withOrgTransaction(
      pool,
      orgId,
      (transaction) => {
        leaked = transaction;
        return Promise.resolve();
      },
      { signal: signal() },
    );
    if (leaked === undefined) {
      throw new Error('The work did not run.');
    }
    expect(() => queryRunnerOf(leaked as OrgTransaction)).toThrow(
      'was not created by withOrgTransaction',
    );
  });
});

describe('withUserTransaction', () => {
  const parsedUserId = UserId.parse('01936d8a-0000-7000-8000-000000000002');
  if (!parsedUserId.ok) {
    throw new Error('Invalid test user ID.');
  }
  const userId = parsedUserId.value;

  it('sets the person and a statement timeout for the transaction, then commits', async () => {
    const { pool, recorded } = aRecordingPool();
    const result = await withUserTransaction(
      pool,
      userId,
      async (runner) => {
        await runner.query('SELECT 42', []);
        return 'done';
      },
      { signal: signal(), statementTimeoutMs: 1_500 },
    );
    expect(result).toBe('done');
    expect(recorded.statements).toEqual([
      'BEGIN ISOLATION LEVEL READ COMMITTED',
      "SELECT set_config('crewboard.user_id', $1, true), set_config('statement_timeout', $2, true)",
      'SELECT 42',
      'COMMIT',
    ]);
    expect(recorded.values[1]).toEqual([userId, '1500ms']);
  });

  it('acts for nobody when given no person', async () => {
    const { pool, recorded } = aRecordingPool();
    await withUserTransaction(pool, undefined, () => Promise.resolve(), { signal: signal() });
    expect(recorded.values[1]).toEqual(['', '5000ms']);
  });

  it('rolls back and rethrows when the work throws', async () => {
    const { pool, recorded } = aRecordingPool();
    await expect(
      withUserTransaction(pool, userId, () => Promise.reject(new Error('boom')), {
        signal: signal(),
      }),
    ).rejects.toThrow('boom');
    expect(recorded.statements.at(-1)).toBe('ROLLBACK');
  });

  it('makes its queries fail once it has ended', async () => {
    const { pool } = aRecordingPool();
    let kept: { query: (text: string, values: readonly unknown[]) => Promise<unknown> } | undefined;
    await withUserTransaction(
      pool,
      userId,
      (runner) => {
        kept = runner;
        return Promise.resolve();
      },
      { signal: signal() },
    );
    await expect(kept?.query('SELECT 1', [])).rejects.toThrow('already ended');
  });
});
