import { setTimeout as sleep } from 'node:timers/promises';
import {
  createListenConnection,
  outboxChannel,
  progressChannel,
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
        (transaction) => eventStore.readEventsPastUnknown(transaction, { afterSeq, limit }),
        { signal },
      ),
    lastSeq: (orgId, signal) =>
      withOrgTransaction(pool, orgId, (transaction) => eventStore.lastSeq(transaction), {
        signal,
      }),
  };
}

/**
 * Starts the server's one listening connection, however many streams are open (ADR 0023), and
 * feeds its notifications to the hubs. An outbox notification wakes the organization's live feeds
 * and its progress streams, which learn from it that a job ended; a progress notification wakes
 * only its progress streams (ADR 0038). A reconnect wakes every stream, to catch up on what was
 * written while the connection was away.
 */
export function startFeedNotifications(deps: {
  /** A `postgres://` URL. It contains a password: never log it. */
  readonly connectionString: string;
  readonly applicationName: string;
  readonly hub: FeedHub;
  readonly progressHub: FeedHub;
  readonly random: Random;
  readonly log: OutboxNotificationsLog;
}): RunningNotifications {
  return startOutboxNotifications({
    connect: () =>
      createListenConnection({
        connectionString: deps.connectionString,
        applicationName: deps.applicationName,
      }),
    channels: [outboxChannel, progressChannel],
    onNotification: (orgId, channel) => {
      if (channel === outboxChannel) {
        deps.hub.wake(orgId);
      }
      deps.progressHub.wake(orgId);
    },
    onListening: () => {
      deps.hub.wakeAll();
      deps.progressHub.wakeAll();
    },
    random: deps.random,
    sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
    log: deps.log,
  });
}
