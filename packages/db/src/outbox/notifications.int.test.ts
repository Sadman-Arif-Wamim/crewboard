import type { OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { testCatalogue } from '../test-support/catalogue.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { anOrganization } from '../test-support/seed.ts';
import { withOrgTransaction } from '../transaction.ts';
import {
  createListenConnection,
  startOutboxNotifications,
  type RunningNotifications,
} from './notifications.ts';

const clock = createManualClock({ startEpochMs: Date.UTC(2026, 11, 10, 15) });
const ids = createSeededIdGenerator(clock, createSeededRandom(41));
const store = createEventStore({ clock, ids, catalogue: testCatalogue });

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

/** Appends `count` events in one transaction, then commits, or rolls back if `rollBack`. */
async function appendEvents(orgId: OrgId, count: number, rollBack = false): Promise<void> {
  const appending = withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      for (let n = 0; n < count; n += 1) {
        const appended = await store.append(transaction, {
          type: 'example.recorded',
          version: 1,
          actor: { kind: 'system', component: 'test' },
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          payload: { n },
        });
        if (!appended.ok) {
          throw new Error(appended.error.message);
        }
      }
      if (rollBack) {
        throw new Error('example rollback');
      }
    },
    { signal: AbortSignal.timeout(20_000) },
  );
  await (rollBack ? expect(appending).rejects.toThrow('example rollback') : appending);
}

/** Listens as crewboard_app under `applicationName`, so a test can find its session. */
function listen(applicationName: string) {
  const notified: OrgId[] = [];
  let listenings = 0;
  const notifications: RunningNotifications = startOutboxNotifications(
    {
      connect: () => createListenConnection({ connectionString: postgres.appUrl, applicationName }),
      onNotification: (orgId) => notified.push(orgId),
      onListening: () => {
        listenings += 1;
      },
      random: createSeededRandom(1),
      sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    },
    { initialRetryDelayMs: 50, maxRetryDelayMs: 200 },
  );
  return { notifications, notified, listenings: () => listenings };
}

async function sessions(applicationName: string): Promise<number[]> {
  const result = await postgres.owner.query<{ pid: number }>(
    'SELECT pid FROM pg_stat_activity WHERE application_name = $1',
    [applicationName],
  );
  return result.rows.map((row) => row.pid);
}

const waitOptions = { timeout: 10_000, interval: 25 };

describe('outbox notifications', () => {
  it('notify once per committed transaction, with the organization ID, and never for a rollback', async () => {
    const [committed, rolledBack, marker] = [
      await anOrganization(postgres.owner, ids),
      await anOrganization(postgres.owner, ids),
      await anOrganization(postgres.owner, ids),
    ];
    const { notifications, notified, listenings } = listen('crewboard-notify-test');
    try {
      await vi.waitFor(() => {
        expect(listenings()).toBe(1);
      }, waitOptions);
      await appendEvents(committed, 3);
      await appendEvents(rolledBack, 2, true);
      await appendEvents(marker, 1);
      // Notifications arrive in commit order, so once the marker's has, the others have too.
      await vi.waitFor(() => {
        expect(notified).toContain(marker);
      }, waitOptions);
      expect(notified).toEqual([committed, marker]);
    } finally {
      await notifications.stop();
    }
  });

  it('reconnect once their session is terminated, and hear later events', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const name = 'crewboard-reconnect-test';
    const { notifications, notified, listenings } = listen(name);
    try {
      await vi.waitFor(() => {
        expect(listenings()).toBe(1);
      }, waitOptions);
      const [pid] = await sessions(name);
      const terminated = await postgres.owner.query<{ terminated: boolean }>(
        'SELECT pg_terminate_backend($1, 10000) AS terminated',
        [pid],
      );
      expect(terminated.rows).toEqual([{ terminated: true }]);

      await vi.waitFor(() => {
        expect(listenings()).toBe(2);
      }, waitOptions);
      await appendEvents(orgId, 1);
      await vi.waitFor(() => {
        expect(notified).toEqual([orgId]);
      }, waitOptions);
    } finally {
      await notifications.stop();
    }
  });

  it('close their connection on stop', async () => {
    const name = 'crewboard-stop-test';
    const { notifications, listenings } = listen(name);
    await vi.waitFor(() => {
      expect(listenings()).toBe(1);
    }, waitOptions);
    expect(await sessions(name)).toHaveLength(1);

    await notifications.stop();
    await vi.waitFor(async () => {
      expect(await sessions(name)).toEqual([]);
    }, waitOptions);
  });
});
