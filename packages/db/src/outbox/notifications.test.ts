import { OrgId } from '@crewboard/kernel';
import { createSeededRandom } from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import {
  outboxChannel,
  progressChannel,
  startOutboxNotifications,
  type ListenConnection,
  type ListenHandlers,
  type NotificationChannel,
} from './notifications.ts';

const parsedOrgId = OrgId.parse('01936d8a-0000-7000-8000-00000000000a');
if (!parsedOrgId.ok) {
  throw new Error('Invalid test organization ID.');
}
const orgA = parsedOrgId.value;

/** Values in arrival order; `next` waits for one if none has arrived yet. */
function aQueue<T>() {
  const items: T[] = [];
  const waiters: ((item: T) => void)[] = [];
  return {
    push: (item: T): void => {
      const waiter = waiters.shift();
      if (waiter === undefined) {
        items.push(item);
      } else {
        waiter(item);
      }
    },
    next: (): Promise<T> => {
      const item = items.shift();
      return item === undefined
        ? new Promise((resolve) => waiters.push(resolve))
        : Promise.resolve(item);
    },
  };
}

/** A connection that connects, fails to, or hangs until it is ended. */
function aConnection(connects: 'ok' | Error | 'hang' = 'ok') {
  const state: { handlers?: ListenHandlers; ended: boolean; queries: string[] } = {
    ended: false,
    queries: [],
  };
  let endConnecting = (): void => undefined;
  const connection: ListenConnection = {
    connect: () => {
      if (connects === 'hang') {
        return new Promise((_resolve, reject) => {
          endConnecting = () => {
            reject(new Error('The connection ended while connecting.'));
          };
        });
      }
      return connects === 'ok' ? Promise.resolve() : Promise.reject(connects);
    },
    query: (text) => {
      state.queries.push(text);
      return Promise.resolve();
    },
    end: () => {
      state.ended = true;
      endConnecting();
      return Promise.resolve();
    },
    handle: (handlers) => {
      state.handlers = handlers;
    },
  };
  return {
    connection,
    state,
    notify: (channel: string, payload: string | undefined) =>
      state.handlers?.notification(channel, payload),
    fail: (error: Error) => state.handlers?.error(error),
  };
}

type FakeConnection = ReturnType<typeof aConnection>;

interface LogLine {
  readonly level: 'info' | 'warn' | 'error';
  readonly details: Record<string, unknown>;
  readonly message: string;
}

function aListener(connections: FakeConnection[], channels?: readonly NotificationChannel[]) {
  const notified: OrgId[] = [];
  const channelsNotified: NotificationChannel[] = [];
  const listening = aQueue<undefined>();
  const sleeps = aQueue<{ readonly durationMs: number; wake(): void }>();
  const logs: LogLine[] = [];
  let connects = 0;
  const notifications = startOutboxNotifications({
    connect: () => {
      const next = connections[connects];
      connects += 1;
      if (next === undefined) {
        throw new Error('The test scripted no more connections.');
      }
      return next.connection;
    },
    onNotification: (orgId, channel) => {
      notified.push(orgId);
      channelsNotified.push(channel);
    },
    ...(channels === undefined ? {} : { channels }),
    onListening: () => {
      listening.push(undefined);
    },
    random: createSeededRandom(40),
    sleep: (durationMs, signal) =>
      new Promise<void>((resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            reject(new Error('The wait was aborted.'));
          },
          { once: true },
        );
        sleeps.push({ durationMs, wake: resolve });
      }),
    log: {
      info: (details, message) => logs.push({ level: 'info', details, message }),
      warn: (details, message) => logs.push({ level: 'warn', details, message }),
      error: (details, message) => logs.push({ level: 'error', details, message }),
    },
  });
  return {
    ...{ notifications, notified, channelsNotified, listening, sleeps, logs },
    connects: () => connects,
  };
}

describe('startOutboxNotifications', () => {
  it('listens on the outbox channel and reports only organization IDs sent on it', async () => {
    const first = aConnection();
    const { notifications, notified, listening } = aListener([first]);

    await listening.next();
    expect(first.state.queries).toEqual([`LISTEN ${outboxChannel}`]);
    first.notify(outboxChannel, orgA);
    first.notify(outboxChannel, 'not-an-organization-id');
    first.notify(outboxChannel, undefined);
    first.notify('another_channel', orgA);
    expect(notified).toEqual([orgA]);

    await notifications.stop();
    expect(first.state.ended).toBe(true);
  });

  it('listens on every channel it is given, and says which one each notification came on', async () => {
    const first = aConnection();
    const { notifications, notified, channelsNotified, listening } = aListener(
      [first],
      [outboxChannel, progressChannel],
    );

    await listening.next();
    expect(first.state.queries).toEqual([`LISTEN ${outboxChannel}`, `LISTEN ${progressChannel}`]);
    first.notify(progressChannel, orgA);
    first.notify(outboxChannel, orgA);
    first.notify('another_channel', orgA);
    expect(notified).toEqual([orgA, orgA]);
    expect(channelsNotified).toEqual([progressChannel, outboxChannel]);

    await notifications.stop();
  });

  it('ignores progress notifications unless it listens for them', async () => {
    const first = aConnection();
    const { notifications, notified, listening } = aListener([first]);

    await listening.next();
    first.notify(progressChannel, orgA);
    expect(notified).toEqual([]);

    await notifications.stop();
  });

  it('replaces a lost connection at once, logging the loss once, and catches up after', async () => {
    const [first, second] = [aConnection(), aConnection()];
    const { notifications, listening, logs } = aListener([first, second]);
    const lostBecause = new Error('terminating connection due to administrator command');

    await listening.next();
    first.fail(lostBecause);
    await listening.next();
    expect(first.state.ended).toBe(true);
    expect(logs).toEqual([
      { level: 'info', details: {}, message: 'listening for outbox notifications' },
      {
        level: 'warn',
        details: { err: lostBecause },
        message: 'lost the outbox notification connection; reconnecting',
      },
      { level: 'info', details: {}, message: 'listening for outbox notifications' },
    ]);
    await notifications.stop();
  });

  it('retries failed connects with growing waits, one log line each, and starts over after a success', async () => {
    const refused = new Error('example connection refused');
    const [fourth, fifth] = [aConnection(), aConnection(refused)];
    const { notifications, listening, sleeps, logs } = aListener([
      aConnection(refused),
      aConnection(refused),
      aConnection(refused),
      fourth,
      fifth,
    ]);
    const failures = (): unknown[] =>
      logs.filter((line) => line.level === 'error').map((line) => line.details['attempt']);

    const waits: number[] = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const sleep = await sleeps.next();
      waits.push(sleep.durationMs);
      sleep.wake();
    }
    await listening.next();
    expect(failures()).toEqual([1, 2, 3]);
    expect(waits[0]).toBeLessThanOrEqual(1_000);
    expect(waits[1]).toBeGreaterThanOrEqual(1_000);
    expect(waits[2]).toBeGreaterThanOrEqual(2_000);

    fourth.fail(new Error('example connection reset'));
    await sleeps.next();
    expect(failures()).toEqual([1, 2, 3, 1]);
    await notifications.stop();
  });

  it('on stop, ends a wait between connects without connecting again', async () => {
    const { notifications, sleeps, logs, connects } = aListener([
      aConnection(new Error('refused')),
    ]);

    await sleeps.next();
    await notifications.stop();
    expect(connects()).toBe(1);
    expect(logs).toHaveLength(1);
  });

  it('on stop, ends a connection that is still connecting, without logging a failure', async () => {
    const connecting = aConnection('hang');
    const { notifications, logs, connects } = aListener([connecting]);

    await Promise.resolve();
    await notifications.stop();
    expect(connects()).toBe(1);
    expect(connecting.state.ended).toBe(true);
    expect(logs).toEqual([]);
  });
});
