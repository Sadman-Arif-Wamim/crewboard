import { setTimeout as sleep } from 'node:timers/promises';
import {
  createListenConnection,
  startOutboxNotifications,
  withOrgTransaction,
  type EventStore,
  type OutboxNotificationsLog,
  type RunningNotifications,
  type TransactionPool,
} from '@crewboard/db';
import type { Random } from '@crewboard/kernel';
import type { FeedHub } from './hub.ts';
import type { FeedEvents } from './stream.ts';

/** The feed's reads: each in its own transaction, under the organization's row-level security. */
export function createFeedEvents(pool: TransactionPool, eventStore: EventStore): FeedEvents {
  return {
    read: (orgId, afterSeq, limit, signal) =>
      withOrgTransaction(
        pool,
        orgId,
        (transaction) => eventStore.readEvents(transaction, { afterSeq, limit }),
        { signal },
      ),
    lastSeq: (orgId, signal) =>
      withOrgTransaction(pool, orgId, (transaction) => eventStore.lastSeq(transaction), {
        signal,
      }),
  };
}

/**
 * Starts the server's one listening connection, however many feeds are open (ADR 0023), and
 * feeds its notifications to the hub. A reconnect wakes every feed, to catch events written while
 * the connection was away.
 */
export function startFeedNotifications(deps: {
  /** A `postgres://` URL. It contains a password: never log it. */
  readonly connectionString: string;
  readonly applicationName: string;
  readonly hub: FeedHub;
  readonly random: Random;
  readonly log: OutboxNotificationsLog;
}): RunningNotifications {
  return startOutboxNotifications({
    connect: () =>
      createListenConnection({
        connectionString: deps.connectionString,
        applicationName: deps.applicationName,
      }),
    onNotification: (orgId) => {
      deps.hub.wake(orgId);
    },
    onListening: () => {
      deps.hub.wakeAll();
    },
    random: deps.random,
    sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
    log: deps.log,
  });
}
