import type { OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore, type ReadEvent } from '../events/event-store.ts';
import { booleanField, integerField, stringField } from '../rows.ts';
import { testCatalogue } from '../test-support/catalogue.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { anOrganization } from '../test-support/seed.ts';
import { checkConsumerIdempotent } from '../testing.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import {
  deliverOutboxBatch,
  outboxBacklog,
  outboxLagSeconds,
  undeliveredSql,
  type OutboxConsumer,
  type OutboxDeliveryDeps,
} from './delivery.ts';

const clock = createManualClock({ startEpochMs: Date.UTC(2026, 11, 10, 9, 0, 0, 0) });
const ids = createSeededIdGenerator(clock, createSeededRandom(40));
const store = createEventStore({ clock, ids, catalogue: testCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = (): AbortSignal => AbortSignal.timeout(20_000);

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  // What the test consumers write: a database effect that must commit with its delivery mark.
  await postgres.owner.query(
    'CREATE TABLE example_consumer_effects (org_id uuid NOT NULL, event_id uuid NOT NULL, seq bigint NOT NULL)',
  );
  await postgres.owner.query('GRANT SELECT, INSERT ON example_consumer_effects TO crewboard_app');
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

/** Appends `count` events in one transaction, so they share a timestamp. */
async function appendEvents(orgId: OrgId, count: number): Promise<void> {
  await withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      for (let n = 0; n < count; n += 1) {
        const event = { type: 'example.recorded', version: 1, traceId, payload: { n } } as const;
        const appended = await store.append(transaction, {
          ...event,
          actor: { kind: 'system', component: 'test' },
        });
        if (!appended.ok) {
          throw new Error(appended.error.message);
        }
      }
    },
    { signal: signal() },
  );
}

/** Records each arrival, and writes an effect once per event ID. */
function recordingConsumer(arrived: number[] = [], name = 'recording'): OutboxConsumer {
  return {
    name,
    consume: async (transaction, event) => {
      arrived.push(event.seq);
      await queryRunnerOf(transaction).query(
        `INSERT INTO example_consumer_effects (org_id, event_id, seq)
         SELECT $1, $2, $3
         WHERE NOT EXISTS (SELECT FROM example_consumer_effects WHERE event_id = $2)`,
        [transaction.orgId, event.id, event.seq],
      );
    },
  };
}

function deps(...consumers: OutboxConsumer[]): OutboxDeliveryDeps {
  return { pool: postgres.app, catalogue: testCatalogue, consumers, batchSize: 2 };
}

async function deliverAll(orgId: OrgId, delivery: OutboxDeliveryDeps): Promise<void> {
  for (;;) {
    const outcome = await deliverOutboxBatch(delivery, orgId, signal());
    if (outcome.kind !== 'delivered') {
      throw new Error(`Expected a delivery, got ${outcome.kind}.`);
    }
    if (!outcome.mayHaveMore) {
      return;
    }
  }
}

async function seqs(sql: string, orgId: OrgId): Promise<number[]> {
  const result = await postgres.owner.query<{ seq: string }>(sql, [orgId]);
  return result.rows.map((row) => Number(row.seq));
}

const undelivered = (orgId: OrgId): Promise<number[]> =>
  seqs(
    `SELECT e.seq FROM outbox o JOIN events e ON e.id = o.event_id
     WHERE o.org_id = $1 AND o.delivered_at IS NULL ORDER BY e.seq`,
    orgId,
  );
const effects = (orgId: OrgId): Promise<number[]> =>
  seqs('SELECT seq FROM example_consumer_effects WHERE org_id = $1 ORDER BY seq', orgId);

describe('deliverOutboxBatch', () => {
  it('delivers an event inside the trace that wrote it', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const traceparent = `00-${traceId}-00f067aa0ba902b7-01`;
    const traced = createEventStore({
      clock,
      ids,
      catalogue: testCatalogue,
      traceparent: () => traceparent,
    });
    await withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        const appended = await traced.append(transaction, {
          ...{ type: 'example.recorded', version: 1, traceId, payload: { n: 1 } },
          actor: { kind: 'system', component: 'test' },
        });
        expect(appended.ok).toBe(true);
      },
      { signal: signal() },
    );
    const entered: string[] = [];

    await deliverAll(orgId, {
      ...deps(recordingConsumer()),
      inTrace: (given, work) => {
        entered.push(given);
        return work();
      },
    });

    expect(entered).toEqual([traceparent]);
    expect(await undelivered(orgId)).toEqual([]);
  });

  it('delivers in seq order, even when events share a transaction and a timestamp', async () => {
    const [orgA, orgB] = [
      await anOrganization(postgres.owner, ids),
      await anOrganization(postgres.owner, ids),
    ];
    await appendEvents(orgA, 3);
    await appendEvents(orgB, 2);
    await appendEvents(orgA, 2);
    const arrivedA: number[] = [];
    const arrivedB: number[] = [];

    await deliverAll(orgA, deps(recordingConsumer(arrivedA)));
    await deliverAll(orgB, deps(recordingConsumer(arrivedB)));

    expect(arrivedA).toEqual([1, 2, 3, 4, 5]);
    expect(arrivedB).toEqual([1, 2]);
    expect(await undelivered(orgA)).toEqual([]);
  });

  it('stops at a failing consumer, undoing only that event, and delivers it on a retry', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await appendEvents(orgId, 3);
    const failing: OutboxConsumer = {
      name: 'failing',
      consume: (_transaction, event) =>
        event.seq === 2 ? Promise.reject(new Error('example failure')) : Promise.resolve(),
    };

    const outcome = await deliverOutboxBatch(
      { ...deps(recordingConsumer(), failing), batchSize: 10 },
      orgId,
      signal(),
    );

    expect(outcome).toMatchObject({ kind: 'failed', count: 1, seq: 2, consumer: 'failing' });
    expect(await effects(orgId)).toEqual([1]);
    expect(await undelivered(orgId)).toEqual([2, 3]);

    const arrived: number[] = [];
    await deliverAll(orgId, deps(recordingConsumer(arrived)));
    expect(arrived).toEqual([2, 3]);
    expect(await effects(orgId)).toEqual([1, 2, 3]);
  });

  // What a worker of the release before does at an event type a newer server writes (ADR 0058).
  it('stops at an event type it does not know, and goes on once its catalogue has it', async () => {
    const [orgId, other] = [
      await anOrganization(postgres.owner, ids),
      await anOrganization(postgres.owner, ids),
    ];
    const newer = { ...testCatalogue, 'example.edited': testCatalogue['example.recorded'] };
    await appendEvents(orgId, 1);
    await withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        const appended = await createEventStore({ clock, ids, catalogue: newer }).append(
          transaction,
          {
            ...{ type: 'example.edited', version: 1, traceId, payload: {} },
            actor: { kind: 'system', component: 'test' },
          },
        );
        expect(appended.ok).toBe(true);
      },
      { signal: signal() },
    );
    await appendEvents(orgId, 1);
    await appendEvents(other, 1);

    const arrived: number[] = [];
    const old = { ...deps(recordingConsumer(arrived)), batchSize: 10 };
    await expect(deliverOutboxBatch(old, orgId, signal())).rejects.toThrow();
    // Nothing is lost or skipped, and no other organization waits.
    expect(await undelivered(orgId)).toEqual([1, 2, 3]);
    expect(await effects(orgId)).toEqual([]);
    await deliverAll(other, old);
    expect(await undelivered(other)).toEqual([]);

    arrived.length = 0;
    await deliverAll(orgId, { ...old, catalogue: newer });
    expect(arrived).toEqual([1, 2, 3]);
    expect(await effects(orgId)).toEqual([1, 2, 3]);
  });

  it('redelivers a batch killed midway, so after a restart every event arrives in order', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await appendEvents(orgId, 5);
    const record = recordingConsumer();
    const terminated: unknown[] = [];
    const dying: OutboxConsumer = {
      name: 'dying',
      consume: async (transaction, event, signal) => {
        await record.consume(transaction, event, signal);
        if (event.seq === 3) {
          // The dispatcher's session dies mid-transaction. Given a timeout, pg_terminate_backend
          // returns only once the session has exited, so its advisory lock is released too.
          const runner = queryRunnerOf(transaction);
          const self = await runner.query('SELECT pg_backend_pid() AS pid', []);
          const killed = await postgres.owner.query(
            'SELECT pg_terminate_backend($1, 10000) AS terminated',
            [integerField(self.rows[0], 'pid')],
          );
          terminated.push(booleanField(killed.rows[0], 'terminated'));
          await runner.query('SELECT 1', []);
        }
      },
    };

    await expect(
      deliverOutboxBatch({ ...deps(dying), batchSize: 5 }, orgId, signal()),
    ).rejects.toThrow();
    expect(terminated).toEqual([true]);
    expect(await undelivered(orgId)).toEqual([1, 2, 3, 4, 5]);
    expect(await effects(orgId)).toEqual([]);

    const arrived: number[] = [];
    await deliverAll(orgId, deps(recordingConsumer(arrived)));
    expect(arrived).toEqual([1, 2, 3, 4, 5]);
    expect(await effects(orgId)).toEqual([1, 2, 3, 4, 5]);
  });

  it('lets one dispatcher at a time deliver an organization, while others keep flowing', async () => {
    const [orgA, orgB] = [
      await anOrganization(postgres.owner, ids),
      await anOrganization(postgres.owner, ids),
    ];
    await appendEvents(orgA, 1);
    await appendEvents(orgB, 1);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const blocking: OutboxConsumer = {
      name: 'blocking',
      consume: async () => {
        entered.resolve(undefined);
        await release.promise;
      },
    };

    const first = deliverOutboxBatch(deps(blocking), orgA, signal());
    await entered.promise;
    const second = await deliverOutboxBatch(deps(recordingConsumer()), orgA, signal());
    const other = await deliverOutboxBatch(deps(recordingConsumer()), orgB, signal());
    release.resolve(undefined);

    expect(second).toEqual({ kind: 'busy' });
    expect(other).toEqual({ kind: 'delivered', count: 1, mayHaveMore: false });
    expect(await first).toEqual({ kind: 'delivered', count: 1, mayHaveMore: false });
  });

  it('prints the plan of its read query, for the pull request', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await appendEvents(orgId, 300);
    await deliverOutboxBatch({ ...deps(), batchSize: 200 }, orgId, signal());
    await postgres.owner.query('ANALYZE outbox, events');

    const plan = await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) =>
        queryRunnerOf(transaction).query(`EXPLAIN (ANALYZE, BUFFERS) ${undeliveredSql}`, [
          orgId,
          100,
        ]),
      { signal: signal() },
    );
    const lines = plan.rows.map((row) => stringField(row, 'QUERY PLAN'));
    process.stdout.write(`\nEXPLAIN (ANALYZE) of the outbox batch read:\n${lines.join('\n')}\n`);
    expect(lines.length).toBeGreaterThan(0);
  });
});

describe("the application role's privileges on the outbox", () => {
  it('allow setting the delivery mark and nothing else', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await appendEvents(orgId, 1);
    const run = (sql: string): Promise<unknown> =>
      withOrgTransaction(
        postgres.app,
        orgId,
        (transaction) => queryRunnerOf(transaction).query(sql, []),
        { signal: signal() },
      );

    await expect(run('UPDATE outbox SET delivered_at = now()')).resolves.toBeDefined();
    await expect(run('UPDATE outbox SET created_at = now()')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(run('DELETE FROM outbox')).rejects.toMatchObject({ code: '42501' });
  });
});

describe('outboxBacklog', () => {
  const ours = async (orgIds: readonly OrgId[]): Promise<OrgId[]> =>
    (await outboxBacklog(postgres.app, { maxOrgs: 10_000, signal: signal() }))
      .map((backlog) => backlog.orgId)
      .filter((orgId) => orgIds.includes(orgId));

  it('lists organizations with undelivered events, oldest first, until they are delivered', async () => {
    const [older, newer] = [
      await anOrganization(postgres.owner, ids),
      await anOrganization(postgres.owner, ids),
    ];
    await appendEvents(newer, 1);
    await appendEvents(older, 1);
    await postgres.owner.query(
      "UPDATE outbox SET created_at = created_at - interval '1 minute' WHERE org_id = $1",
      [older],
    );

    expect(await ours([older, newer])).toEqual([older, newer]);
    await deliverAll(older, deps());
    expect(await ours([older, newer])).toEqual([newer]);
  });
});

describe('outboxLagSeconds', () => {
  it('is how long the oldest undelivered event has waited, by the database clock', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await appendEvents(orgId, 1);
    await postgres.owner.query(
      "UPDATE outbox SET created_at = now() - interval '1 hour' WHERE org_id = $1",
      [orgId],
    );

    const waited = await outboxLagSeconds(postgres.app, signal());
    expect(waited).toBeGreaterThanOrEqual(3_600);
    expect(waited).toBeLessThan(3_660);
    await deliverAll(orgId, deps());
    expect(await outboxLagSeconds(postgres.app, signal())).toBeLessThan(3_600);
  });
});

describe('the cross-organization outbox functions', () => {
  it.each([
    [
      'public.crewboard_outbox_backlog(integer)',
      'SELECT * FROM public.crewboard_outbox_backlog(10)',
    ],
    ['public.crewboard_outbox_lag_seconds()', 'SELECT public.crewboard_outbox_lag_seconds()'],
  ])('%s refuses to run when its owner is subject to row-level security', async (name, call) => {
    const client = await postgres.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE ROLE example_plain_owner NOLOGIN NOSUPERUSER NOBYPASSRLS');
      await client.query(`ALTER FUNCTION ${name} OWNER TO example_plain_owner`);
      await client.query('SET LOCAL ROLE crewboard_app');
      await expect(client.query(call)).rejects.toThrow(
        'must be owned by a role that bypasses row-level security',
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('checkConsumerIdempotent', () => {
  async function anEvent(orgId: OrgId): Promise<ReadEvent> {
    await appendEvents(orgId, 1);
    const [event] = await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) => store.readEvents(transaction, { afterSeq: 0 }),
      { signal: signal() },
    );
    if (event === undefined) {
      throw new Error('Expected the appended event.');
    }
    return event;
  }

  const check = async (orgId: OrgId, consumer: OutboxConsumer): Promise<void> =>
    checkConsumerIdempotent({
      pool: postgres.app,
      orgId,
      consumer,
      event: await anEvent(orgId),
      observe: async (transaction) =>
        (
          await queryRunnerOf(transaction).query(
            'SELECT event_id FROM example_consumer_effects WHERE org_id = $1',
            [orgId],
          )
        ).rows,
    });

  it('passes for a consumer that ignores an event ID it has seen', async () => {
    await expect(
      check(await anOrganization(postgres.owner, ids), recordingConsumer()),
    ).resolves.toBeUndefined();
  });

  it('fails for a consumer that repeats its effect', async () => {
    const naive: OutboxConsumer = {
      name: 'naive',
      consume: async (transaction, event) => {
        await queryRunnerOf(transaction).query(
          'INSERT INTO example_consumer_effects (org_id, event_id, seq) VALUES ($1, $2, $3)',
          [transaction.orgId, event.id, event.seq],
        );
      },
    };
    await expect(check(await anOrganization(postgres.owner, ids), naive)).rejects.toThrow(
      'Consumer naive is not idempotent',
    );
  });
});
