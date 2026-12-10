import type { OutboxBacklog, OutboxBatchOutcome } from '@crewboard/db';
import { EventId, OrgId } from '@crewboard/kernel';
import { createManualClock, createSeededRandom } from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { startOutboxDispatcher, type OutboxDispatcherOptions } from './outbox-dispatcher.ts';

function parsed<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) {
    throw new Error('Invalid test identifier.');
  }
  return result.value;
}

const orgA = parsed(OrgId.parse('01936d8a-0000-7000-8000-00000000000a'));
const orgB = parsed(OrgId.parse('01936d8a-0000-7000-8000-00000000000b'));
const eventId = parsed(EventId.parse('01936d8a-0000-7000-8000-0000000000e1'));

const delivered: OutboxBatchOutcome = { kind: 'delivered', count: 1, mayHaveMore: false };
const full: OutboxBatchOutcome = { kind: 'delivered', count: 100, mayHaveMore: true };
const failure = new Error('example failure');
const failed: OutboxBatchOutcome = {
  kind: 'failed',
  count: 0,
  eventId,
  seq: 7,
  consumer: 'example-consumer',
  error: failure,
};

type Step = OutboxBatchOutcome | Error | ((signal: AbortSignal) => Promise<OutboxBatchOutcome>);

interface PendingSleep {
  readonly durationMs: number;
  /** Ends the wait as if its time had passed, moving the clock on by it. */
  wake(): void;
}

interface LogLine {
  readonly level: 'warn' | 'error';
  readonly details: Record<string, unknown>;
  readonly message: string;
}

const options: OutboxDispatcherOptions = { pollIntervalMs: 1_000, drainTimeoutMs: 2_000 };

/**
 * Runs the dispatcher against scripted organizations. Each `deliverBatch` call takes the
 * organization's next step, or `delivered` when none is left. Every wait is handed to the test.
 */
function aDispatcher(script: {
  readonly backlog: () => readonly OrgId[] | Error;
  readonly steps?: Partial<Record<OrgId, Step[]>>;
}) {
  const clock = createManualClock({ startEpochMs: Date.UTC(2026, 11, 10, 12) });
  const calls: OrgId[] = [];
  const logs: LogLine[] = [];
  const pending: PendingSleep[] = [];
  const waiters: ((sleep: PendingSleep) => void)[] = [];

  const dispatcher = startOutboxDispatcher(
    {
      backlog: () => {
        const orgIds = script.backlog();
        return orgIds instanceof Error
          ? Promise.reject(orgIds)
          : Promise.resolve(orgIds.map((orgId): OutboxBacklog => ({ orgId, oldestQueuedAtMs: 0 })));
      },
      deliverBatch: (orgId, signal) => {
        calls.push(orgId);
        const step = script.steps?.[orgId]?.shift() ?? delivered;
        if (typeof step === 'function') {
          return step(signal);
        }
        return step instanceof Error ? Promise.reject(step) : Promise.resolve(step);
      },
      clock,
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
          const sleep: PendingSleep = {
            durationMs,
            wake: () => {
              clock.advanceMs(durationMs);
              resolve();
            },
          };
          const waiter = waiters.shift();
          if (waiter === undefined) {
            pending.push(sleep);
          } else {
            waiter(sleep);
          }
        }),
      log: {
        warn: (details, message) => logs.push({ level: 'warn', details, message }),
        error: (details, message) => logs.push({ level: 'error', details, message }),
      },
    },
    options,
  );

  /** The next wait the dispatcher starts, once it starts it. */
  const nextSleep = (): Promise<PendingSleep> => {
    const sleep = pending.shift();
    return sleep === undefined
      ? new Promise((resolve) => waiters.push(resolve))
      : Promise.resolve(sleep);
  };
  return { dispatcher, calls, logs, nextSleep };
}

describe('startOutboxDispatcher', () => {
  it('serves every organization in the backlog each round, then waits the poll interval', async () => {
    const { dispatcher, calls, logs, nextSleep } = aDispatcher({ backlog: () => [orgA, orgB] });

    const first = await nextSleep();
    expect(calls).toEqual([orgA, orgB]);
    expect(first.durationMs).toBe(1_000);
    first.wake();
    await nextSleep();
    expect(calls).toEqual([orgA, orgB, orgA, orgB]);
    expect(logs).toEqual([]);
    await dispatcher.stop();
  });

  it('starts the next round at once while a batch came back full', async () => {
    const { dispatcher, calls, nextSleep } = aDispatcher({
      backlog: () => [orgA],
      steps: { [orgA]: [full, full, delivered] },
    });

    await nextSleep();
    expect(calls).toEqual([orgA, orgA, orgA]);
    await dispatcher.stop();
  });

  it('backs off a failing organization with growing waits and one log line per failure, while others keep flowing', async () => {
    const { dispatcher, calls, logs, nextSleep } = aDispatcher({
      backlog: () => [orgA, orgB],
      steps: { [orgA]: [failed, failed, delivered, failed] },
    });
    const retryInMs = (index: number): number => Number(logs[index]?.details['retry_in_ms']);

    let sleep = await nextSleep();
    expect(logs).toEqual([
      {
        level: 'error',
        details: {
          org_id: orgA,
          event_id: eventId,
          seq: 7,
          consumer: 'example-consumer',
          attempt: 1,
          retry_in_ms: retryInMs(0),
          err: failure,
        },
        message: 'outbox delivery failed; retrying the organization later',
      },
    ]);
    expect(retryInMs(0)).toBeGreaterThanOrEqual(500);
    expect(retryInMs(0)).toBeLessThanOrEqual(1_000);

    // The poll interval is at least the first wait, so the next round retries orgA.
    sleep.wake();
    sleep = await nextSleep();
    expect(logs[1]?.details['attempt']).toBe(2);
    expect(retryInMs(1)).toBeGreaterThanOrEqual(1_000);
    expect(retryInMs(1)).toBeLessThanOrEqual(2_000);

    // Within the second wait, orgA is skipped while orgB is still served.
    const before = calls.length;
    sleep.wake();
    sleep = await nextSleep();
    expect(calls.slice(before)).toEqual(retryInMs(1) > 1_000 ? [orgB] : [orgA, orgB]);

    // Once orgA delivers, its next failure starts again from the first wait.
    while (logs.length < 3) {
      sleep.wake();
      sleep = await nextSleep();
    }
    expect(logs[2]?.details['attempt']).toBe(1);
    expect(logs).toHaveLength(3);
    await dispatcher.stop();
  });

  it('backs off an organization whose batch threw, as it would one that failed', async () => {
    const error = new Error('example database fault');
    const { dispatcher, logs, nextSleep } = aDispatcher({
      backlog: () => [orgA],
      steps: { [orgA]: [error] },
    });

    await nextSleep();
    expect(logs).toEqual([
      {
        level: 'error',
        details: {
          org_id: orgA,
          attempt: 1,
          retry_in_ms: logs[0]?.details['retry_in_ms'],
          err: error,
        },
        message: 'outbox delivery failed; retrying the organization later',
      },
    ]);
    await dispatcher.stop();
  });

  it('neither backs off nor logs when another dispatcher holds the organization', async () => {
    const { dispatcher, calls, logs, nextSleep } = aDispatcher({
      backlog: () => [orgA],
      steps: { [orgA]: [{ kind: 'busy' }] },
    });

    (await nextSleep()).wake();
    await nextSleep();
    expect(calls).toEqual([orgA, orgA]);
    expect(logs).toEqual([]);
    await dispatcher.stop();
  });

  it('logs a failed backlog read once, and waits longer after each one', async () => {
    const error = new Error('example connection refused');
    const { dispatcher, calls, logs, nextSleep } = aDispatcher({ backlog: () => error });

    const first = await nextSleep();
    first.wake();
    const second = await nextSleep();
    expect(calls).toEqual([]);
    expect(logs.map((line) => [line.message, line.details['attempt']])).toEqual([
      ['could not read the outbox backlog; retrying later', 1],
      ['could not read the outbox backlog; retrying later', 2],
    ]);
    expect(first.durationMs).toBeLessThanOrEqual(1_000);
    expect(second.durationMs).toBeGreaterThanOrEqual(1_000);
    await dispatcher.stop();
  });

  it('starts the next round at once when woken during the wait', async () => {
    const { dispatcher, calls, logs, nextSleep } = aDispatcher({ backlog: () => [orgA] });

    await nextSleep();
    dispatcher.wake();
    await nextSleep();
    expect(calls).toEqual([orgA, orgA]);
    expect(logs).toEqual([]);
    await dispatcher.stop();
  });

  it('adds one round, however many wakes arrive during a round', async () => {
    let wakeTwice = (): void => undefined;
    const { dispatcher, calls, nextSleep } = aDispatcher({
      backlog: () => [orgA],
      steps: {
        [orgA]: [
          () => {
            wakeTwice();
            return Promise.resolve(delivered);
          },
        ],
      },
    });
    wakeTwice = () => {
      dispatcher.wake();
      dispatcher.wake();
    };

    await nextSleep();
    expect(calls).toEqual([orgA, orgA]);
    await dispatcher.stop();
  });

  it('keeps a backing-off organization waiting when woken', async () => {
    const { dispatcher, calls, nextSleep } = aDispatcher({
      backlog: () => [orgA],
      steps: { [orgA]: [failed] },
    });

    await nextSleep();
    dispatcher.wake();
    await nextSleep();
    expect(calls).toEqual([orgA]);
    await dispatcher.stop();
  });

  it('stops waiting at once when stopped between rounds', async () => {
    const { dispatcher, calls, nextSleep } = aDispatcher({ backlog: () => [] });

    await nextSleep();
    await dispatcher.stop();
    expect(calls).toEqual([]);
  });

  it('on stop, lets the batch in flight finish and starts no new one', async () => {
    const entered = Promise.withResolvers<undefined>();
    const held = Promise.withResolvers<OutboxBatchOutcome>();
    const { dispatcher, calls, logs, nextSleep } = aDispatcher({
      backlog: () => [orgA, orgB],
      steps: {
        [orgA]: [
          () => {
            entered.resolve(undefined);
            return held.promise;
          },
        ],
      },
    });

    await entered.promise;
    const stopped = dispatcher.stop();
    const drain = await nextSleep();
    expect(drain.durationMs).toBe(2_000);
    held.resolve(delivered);
    await stopped;
    expect(calls).toEqual([orgA]);
    expect(logs).toEqual([]);
  });

  it('on stop, aborts the batch in flight at the drain deadline, without counting it as a failure', async () => {
    const entered = Promise.withResolvers<undefined>();
    const { dispatcher, calls, logs, nextSleep } = aDispatcher({
      backlog: () => [orgA, orgB],
      steps: {
        [orgA]: [
          (signal) => {
            entered.resolve(undefined);
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                reject(new Error('The batch was rolled back.'));
              });
            });
          },
        ],
      },
    });

    await entered.promise;
    const stopped = dispatcher.stop();
    (await nextSleep()).wake();
    await stopped;
    expect(calls).toEqual([orgA]);
    expect(logs).toEqual([
      {
        level: 'warn',
        details: { drain_timeout_ms: 2_000 },
        message:
          'outbox drain deadline passed; aborting the batch in flight, which is delivered again later',
      },
    ]);
  });
});
