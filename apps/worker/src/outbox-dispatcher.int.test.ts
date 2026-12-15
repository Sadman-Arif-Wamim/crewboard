// The dispatcher loop with a test consumer, against a database of this file's own started with
// Testcontainers: the Compose stack's worker delivers every event in the stack's database, and
// would take these. Each test's loop only sees the organizations that test creates.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createEventStore,
  createListenConnection,
  deliverOutboxBatch,
  outboxBacklog,
  startOutboxNotifications,
  withOrgTransaction,
  type OutboxConsumer,
} from '@crewboard/db';
import {
  anOrganization as anOrganizationIn,
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '@crewboard/db/testing';
import { eventType, type EventCatalogue } from '@crewboard/domain';
import type { OrgId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  startOutboxDispatcher,
  type OutboxDispatcherOptions,
  type RunningDispatcher,
} from './outbox-dispatcher.ts';

let db: TestPostgres;

beforeAll(async () => {
  db = await startMigratedPostgres();
  return () => db.stop();
}, startupTimeoutMs);

const catalogue = {
  'example.recorded': eventType(z.strictObject({ n: z.number() })),
} as const satisfies EventCatalogue;
const store = createEventStore({ clock: systemClock, ids: systemIdGenerator, catalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = (): AbortSignal => AbortSignal.timeout(20_000);

function anOrganization(): Promise<OrgId> {
  return anOrganizationIn(db.owner, systemIdGenerator);
}

async function appendEvents(orgId: OrgId, count: number): Promise<void> {
  await withOrgTransaction(
    db.app,
    orgId,
    async (transaction) => {
      for (let n = 0; n < count; n += 1) {
        const appended = await store.append(transaction, {
          type: 'example.recorded',
          version: 1,
          actor: { kind: 'system', component: 'test' },
          traceId,
          payload: { n },
        });
        if (!appended.ok) {
          throw new Error(appended.error.message);
        }
      }
    },
    { signal: signal() },
  );
}

interface Run {
  readonly dispatcher: RunningDispatcher;
  readonly errors: Record<string, unknown>[];
}

/** Starts the loop over `orgIds` only, with fast retries and, unless given, fast polling. */
function run(orgIds: readonly OrgId[], consumer: OutboxConsumer, pollIntervalMs = 50): Run {
  const errors: Record<string, unknown>[] = [];
  const options: OutboxDispatcherOptions = {
    pollIntervalMs,
    drainTimeoutMs: 5_000,
    // Every organization, so a backlog other tests leave behind never crowds these out.
    maxOrgsPerRound: 10_000,
    initialRetryDelayMs: 50,
    maxRetryDelayMs: 200,
  };
  const dispatcher = startOutboxDispatcher(
    {
      backlog: async (backlogOptions) =>
        (await outboxBacklog(db.app, backlogOptions)).filter((entry) =>
          orgIds.includes(entry.orgId),
        ),
      deliverBatch: (orgId, batchSignal) =>
        deliverOutboxBatch(
          { pool: db.app, catalogue, consumers: [consumer], batchSize: 2 },
          orgId,
          batchSignal,
        ),
      clock: systemClock,
      random: systemRandom,
      sleep: (durationMs, sleepSignal) => sleep(durationMs, undefined, { signal: sleepSignal }),
      log: {
        warn: () => undefined,
        error: (details) => errors.push(details),
      },
    },
    options,
  );
  return { dispatcher, errors };
}

/** A consumer that records each arrival as `seq` per organization. */
function recording(): { consumer: OutboxConsumer; arrived: Map<OrgId, number[]> } {
  const arrived = new Map<OrgId, number[]>();
  return {
    arrived,
    consumer: {
      name: 'recording',
      consume: (transaction, event) => {
        arrived.set(transaction.orgId, [...(arrived.get(transaction.orgId) ?? []), event.seq]);
        return Promise.resolve();
      },
    },
  };
}

async function undelivered(orgId: OrgId): Promise<number> {
  const result = await db.owner.query<{ count: string }>(
    'SELECT count(*) AS count FROM outbox WHERE org_id = $1 AND delivered_at IS NULL',
    [orgId],
  );
  return Number(result.rows[0]?.count);
}

describe('the outbox dispatcher', () => {
  it('delivers every event of each organization in seq order, including ones appended while it runs', async () => {
    const [orgA, orgB] = [await anOrganization(), await anOrganization()];
    await appendEvents(orgA, 3);
    await appendEvents(orgB, 3);
    const { consumer, arrived } = recording();
    const { dispatcher, errors } = run([orgA, orgB], consumer);
    try {
      await appendEvents(orgA, 2);
      await vi.waitFor(
        () => {
          expect(arrived.get(orgA)).toEqual([1, 2, 3, 4, 5]);
          expect(arrived.get(orgB)).toEqual([1, 2, 3]);
        },
        { timeout: 10_000, interval: 50 },
      );
    } finally {
      await dispatcher.stop();
    }
    expect(errors).toEqual([]);
    expect(await undelivered(orgA)).toBe(0);
  });

  it('retries an organization whose consumer failed, while another keeps flowing', async () => {
    const [failing, healthy] = [await anOrganization(), await anOrganization()];
    await appendEvents(failing, 2);
    await appendEvents(healthy, 2);
    const { consumer: record, arrived } = recording();
    let failures = 0;
    const consumer: OutboxConsumer = {
      name: 'fails-once',
      consume: async (transaction, event, consumeSignal) => {
        if (transaction.orgId === failing && failures === 0) {
          failures += 1;
          throw new Error('example failure');
        }
        await record.consume(transaction, event, consumeSignal);
      },
    };
    const { dispatcher, errors } = run([failing, healthy], consumer);
    try {
      await vi.waitFor(
        () => {
          expect(arrived.get(failing)).toEqual([1, 2]);
          expect(arrived.get(healthy)).toEqual([1, 2]);
        },
        { timeout: 10_000, interval: 50 },
      );
    } finally {
      await dispatcher.stop();
    }
    expect(errors).toEqual([
      expect.objectContaining({ org_id: failing, seq: 1, consumer: 'fails-once', attempt: 1 }),
    ]);
  });

  it('wakes on a notification instead of waiting out the poll interval', async () => {
    const orgId = await anOrganization();
    const { consumer, arrived } = recording();
    const { dispatcher } = run([orgId], consumer, 60_000);
    let listenings = 0;
    const notifications = startOutboxNotifications({
      connect: () =>
        createListenConnection({
          connectionString: db.appUrl,
          applicationName: 'crewboard-worker-notify-test',
        }),
      onNotification: () => {
        dispatcher.wake();
      },
      onListening: () => {
        listenings += 1;
        dispatcher.wake();
      },
      random: systemRandom,
      sleep: (durationMs, sleepSignal) => sleep(durationMs, undefined, { signal: sleepSignal }),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    try {
      await vi.waitFor(
        () => {
          expect(listenings).toBe(1);
        },
        { timeout: 10_000, interval: 25 },
      );
      await appendEvents(orgId, 2);
      // Far less than the 60 second poll interval: only the notification can explain it.
      await vi.waitFor(
        () => {
          expect(arrived.get(orgId)).toEqual([1, 2]);
        },
        { timeout: 5_000, interval: 25 },
      );
    } finally {
      await notifications.stop();
      await dispatcher.stop();
    }
  });

  it('on stop, lets the batch in flight commit before it resolves', async () => {
    const orgId = await anOrganization();
    await appendEvents(orgId, 2);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const consumer: OutboxConsumer = {
      name: 'slow',
      consume: async (_transaction, event) => {
        if (event.seq === 2) {
          entered.resolve(undefined);
          await release.promise;
        }
      },
    };
    const { dispatcher } = run([orgId], consumer);

    await entered.promise;
    const stopped = dispatcher.stop();
    release.resolve(undefined);
    await stopped;
    expect(await undelivered(orgId)).toBe(0);
  });
});
