import { OrgId, type Random } from '@crewboard/kernel';
import pg from 'pg';
import { retryDelayMs } from '../startup.ts';

/** The channel migration 0006 notifies on, with the organization's ID as the payload. */
export const outboxChannel = 'crewboard_outbox';

/** The channel migration 0025 notifies on when a runner reports progress (ADR 0038). */
export const progressChannel = 'crewboard_progress';

/** The channels a listener may listen on: each notifies with an organization's ID only. */
export type NotificationChannel = typeof outboxChannel | typeof progressChannel;

/** What a listening connection reports, for as long as it lives. */
export interface ListenHandlers {
  readonly notification: (channel: string, payload: string | undefined) => void;
  /** The connection failed, for example because Postgres restarted or ended the session. */
  readonly error: (error: Error) => void;
  readonly end: () => void;
}

/** A connection a listener uses: a pg `Client`, through `createListenConnection`. */
export interface ListenConnection {
  connect(): Promise<unknown>;
  query(text: string): Promise<unknown>;
  end(): Promise<unknown>;
  /** Attaches the handlers; they stay attached until the connection is gone. */
  handle(handlers: ListenHandlers): void;
}

/**
 * Creates a connection of its own for LISTEN, outside any pool: a listening connection must never
 * be handed to another caller. TCP keepalive makes the operating system notice a peer that went
 * away without closing the connection; polling covers whatever it misses (ADR 0021).
 */
export function createListenConnection(options: {
  /** A `postgres://` URL. It contains a password: never log it. */
  readonly connectionString: string;
  readonly applicationName: string;
}): ListenConnection {
  const client = new pg.Client({
    connectionString: options.connectionString,
    application_name: options.applicationName,
    connectionTimeoutMillis: 5_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  return {
    connect: () => client.connect(),
    query: (text) => client.query(text),
    end: () => client.end(),
    handle: (handlers) => {
      client.on('notification', (message) => {
        handlers.notification(message.channel, message.payload);
      });
      client.on('error', handlers.error);
      client.on('end', handlers.end);
    },
  };
}

export interface OutboxNotificationsLog {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface OutboxNotificationsDeps {
  /** A new connection, not yet connected, each time the listener connects. */
  readonly connect: () => ListenConnection;
  /**
   * Called for each notification. The ID is only a hint that the organization has something new
   * on that channel: anything that acts on it checks for itself what is there and who may see it.
   */
  readonly onNotification: (orgId: OrgId, channel: NotificationChannel) => void;
  /** The channels to listen on. Defaults to the outbox's alone. */
  readonly channels?: readonly NotificationChannel[];
  /** Called after every connect, so the caller can catch up on what it missed while away. */
  readonly onListening: () => void;
  /** Spreads reconnects out, so several listeners do not retry in step. */
  readonly random: Random;
  /** Resolves after `durationMs`; rejects as soon as `signal` aborts. */
  readonly sleep: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly log: OutboxNotificationsLog;
}

export interface OutboxNotificationsOptions {
  /** The wait after the first failed connect, before jitter. Defaults to 1 second. */
  readonly initialRetryDelayMs?: number;
  /** The longest wait between connects, before jitter. Defaults to 30 seconds. */
  readonly maxRetryDelayMs?: number;
}

export interface RunningNotifications {
  /** Stops listening and closes the connection; resolves once it is closed. */
  stop(): Promise<void>;
}

/**
 * Listens for outbox notifications and keeps listening: a lost connection is replaced at once,
 * and failed connects are retried with backoff. Each loss and each failed connect is logged once.
 */
export function startOutboxNotifications(
  deps: OutboxNotificationsDeps,
  options: OutboxNotificationsOptions = {},
): RunningNotifications {
  const delays = {
    initialDelayMs: options.initialRetryDelayMs ?? 1_000,
    maxDelayMs: options.maxRetryDelayMs ?? 30_000,
  };
  const channels: readonly NotificationChannel[] = deps.channels ?? [outboxChannel];
  const stopping = new AbortController();
  // A function, not `signal.aborted` inline: stop() changes it while the loop awaits, which
  // narrowing cannot see.
  const isStopping = (): boolean => stopping.signal.aborted;
  const stopped = new Promise<undefined>((resolve) => {
    stopping.signal.addEventListener(
      'abort',
      () => {
        resolve(undefined);
      },
      { once: true },
    );
  });
  const state: { current: ListenConnection | undefined } = { current: undefined };

  /** Connects and listens; resolves with why the connection was later lost, or on stop. */
  async function listen(connection: ListenConnection): Promise<unknown> {
    // Attached before connecting and never removed: pg would turn an unhandled `error` event
    // into an uncaught exception, even after the connection has been given up.
    const lost = new Promise<unknown>((resolve) => {
      connection.handle({
        notification: (channel, payload) => {
          const orgId = OrgId.parse(payload);
          const listened = channels.find((candidate) => candidate === channel);
          // Anyone may notify any channel, so a payload that is not an organization ID is ignored.
          if (listened !== undefined && orgId.ok) {
            deps.onNotification(orgId.value, listened);
          }
        },
        error: resolve,
        end: () => {
          resolve(new Error('The connection ended.'));
        },
      });
    });
    await connection.connect();
    for (const channel of channels) {
      // Channel names are constants of this module, never input.
      await connection.query(`LISTEN ${channel}`);
    }
    if (isStopping()) {
      return undefined;
    }
    deps.log.info({}, 'listening for outbox notifications');
    deps.onListening();
    return Promise.race([lost, stopped]);
  }

  const loop = (async (): Promise<void> => {
    let failures = 0;
    while (!isStopping()) {
      const connection = deps.connect();
      state.current = connection;
      let delayMs = 0;
      try {
        const reason = await listen(connection);
        failures = 0;
        if (!isStopping()) {
          deps.log.warn({ err: reason }, 'lost the outbox notification connection; reconnecting');
        }
      } catch (error) {
        if (!isStopping()) {
          failures += 1;
          delayMs = retryDelayMs(failures, deps.random, delays);
          deps.log.error(
            { err: error, attempt: failures, retry_in_ms: delayMs },
            'could not listen for outbox notifications; retrying later',
          );
        }
      } finally {
        state.current = undefined;
        await connection.end().catch(() => undefined);
      }
      if (delayMs > 0 && !isStopping()) {
        try {
          await deps.sleep(delayMs, stopping.signal);
        } catch (error) {
          // An abort ends the wait early, and the loop condition then stops the loop. Any other
          // failure would make the loop spin without waiting, so it stops instead.
          if (!isStopping()) {
            deps.log.error({ err: error }, 'outbox notifications stopped: their timer failed');
            return;
          }
        }
      }
    }
  })();

  return {
    stop: async () => {
      stopping.abort();
      // Ending the connection also cuts short a connect that is still in progress.
      await state.current?.end().catch(() => undefined);
      await loop;
    },
  };
}
