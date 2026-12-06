import { createManualClock } from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import {
  cleanUpExpiredIdempotencyRecords,
  startIdempotencyCleanup,
  type IdempotencyCleanupDeps,
} from './idempotency-cleanup.ts';

interface DeleteCall {
  readonly expiredBeforeMs: number;
  readonly maxRows: number;
}

/** A log that keeps its lines. */
function aLog() {
  const lines: { readonly level: string; readonly message: string; readonly details: unknown }[] =
    [];
  return {
    lines,
    log: {
      info: (details: Record<string, unknown>, message: string) => {
        lines.push({ level: 'info', message, details });
      },
      error: (details: Record<string, unknown>, message: string) => {
        lines.push({ level: 'error', message, details });
      },
    },
  };
}

/**
 * A sleep the test drives: each call waits until `tick()` and records its duration. It rejects
 * when its signal aborts, like `setTimeout` from `node:timers/promises`.
 */
function aManualSleep() {
  const durations: number[] = [];
  let wake = (): void => undefined;
  let sleeping: Promise<void> = Promise.resolve();
  let entered = (): void => undefined;
  let nextEntry = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const sleep: IdempotencyCleanupDeps['sleep'] = (durationMs, signal) => {
    durations.push(durationMs);
    sleeping = new Promise<void>((resolve, reject) => {
      wake = resolve;
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          reject(new Error('aborted'));
        },
        { once: true },
      );
    });
    entered();
    return sleeping;
  };
  return {
    sleep,
    durations,
    /** Resolves once the loop is waiting in `sleep`. */
    asleep: async () => {
      await nextEntry;
      nextEntry = new Promise<void>((resolve) => {
        entered = resolve;
      });
    },
    tick: () => {
      wake();
    },
  };
}

const runOptions = (signal = new AbortController().signal) => ({
  batchSize: 2,
  maxBatchesPerRun: 3,
  batchTimeoutMs: 1_000,
  signal,
});

describe('cleanUpExpiredIdempotencyRecords', () => {
  it('deletes batches until one comes back short', async () => {
    const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
    const calls: DeleteCall[] = [];
    const results = [2, 2, 1];
    const deleted = await cleanUpExpiredIdempotencyRecords(
      {
        clock,
        deleteExpired: ({ expiredBeforeMs, maxRows }) => {
          calls.push({ expiredBeforeMs, maxRows });
          return Promise.resolve(results[calls.length - 1] ?? 0);
        },
      },
      runOptions(),
    );
    expect(deleted).toBe(5);
    expect(calls).toEqual([
      { expiredBeforeMs: 1_800_000_000_000, maxRows: 2 },
      { expiredBeforeMs: 1_800_000_000_000, maxRows: 2 },
      { expiredBeforeMs: 1_800_000_000_000, maxRows: 2 },
    ]);
  });

  it('stops after the run limit, leaving the rest for the next run', async () => {
    let calls = 0;
    const deleted = await cleanUpExpiredIdempotencyRecords(
      {
        clock: createManualClock({ startEpochMs: 0 }),
        deleteExpired: () => {
          calls += 1;
          return Promise.resolve(2);
        },
      },
      runOptions(),
    );
    expect(calls).toBe(3);
    expect(deleted).toBe(6);
  });

  it('stops at the first empty batch', async () => {
    let calls = 0;
    const deleted = await cleanUpExpiredIdempotencyRecords(
      {
        clock: createManualClock({ startEpochMs: 0 }),
        deleteExpired: () => {
          calls += 1;
          return Promise.resolve(0);
        },
      },
      runOptions(),
    );
    expect(calls).toBe(1);
    expect(deleted).toBe(0);
  });

  it('passes a signal that aborts when the run is stopped', async () => {
    const stopping = new AbortController();
    let seen: AbortSignal | undefined;
    await cleanUpExpiredIdempotencyRecords(
      {
        clock: createManualClock({ startEpochMs: 0 }),
        deleteExpired: ({ signal }) => {
          seen = signal;
          return Promise.resolve(0);
        },
      },
      runOptions(stopping.signal),
    );
    expect(seen?.aborted).toBe(false);
    stopping.abort();
    expect(seen?.aborted).toBe(true);
  });
});

describe('startIdempotencyCleanup', () => {
  it('runs at once, then once per interval, and logs what it deleted', async () => {
    const clock = createManualClock({ startEpochMs: 1_000 });
    const sleep = aManualSleep();
    const { lines, log } = aLog();
    const cutOffs: number[] = [];
    const cleanup = startIdempotencyCleanup(
      {
        clock,
        sleep: sleep.sleep,
        log,
        deleteExpired: ({ expiredBeforeMs }) => {
          cutOffs.push(expiredBeforeMs);
          return Promise.resolve(cutOffs.length === 1 ? 3 : 0);
        },
      },
      { intervalMs: 60_000, batchSize: 10 },
    );

    await sleep.asleep();
    expect(cutOffs).toEqual([1_000]);
    clock.advanceMs(60_000);
    sleep.tick();
    await sleep.asleep();
    expect(cutOffs).toEqual([1_000, 61_000]);
    expect(sleep.durations).toEqual([60_000, 60_000]);
    expect(lines).toEqual([
      { level: 'info', message: 'deleted expired idempotency records', details: { deleted: 3 } },
    ]);

    await cleanup.stop();
  });

  it('logs a failed run once and tries again at the next one', async () => {
    const sleep = aManualSleep();
    const { lines, log } = aLog();
    let calls = 0;
    const cleanup = startIdempotencyCleanup(
      {
        clock: createManualClock({ startEpochMs: 0 }),
        sleep: sleep.sleep,
        log,
        deleteExpired: () => {
          calls += 1;
          return calls === 1
            ? Promise.reject(new Error('example database fault'))
            : Promise.resolve(0);
        },
      },
      { intervalMs: 1_000 },
    );

    await sleep.asleep();
    sleep.tick();
    await sleep.asleep();
    expect(calls).toBe(2);
    expect(lines.map((line) => [line.level, line.message])).toEqual([
      ['error', 'idempotency cleanup failed; retrying at the next run'],
    ]);

    await cleanup.stop();
  });

  it('stops while waiting, without running again', async () => {
    const sleep = aManualSleep();
    const { lines, log } = aLog();
    let calls = 0;
    const cleanup = startIdempotencyCleanup({
      clock: createManualClock({ startEpochMs: 0 }),
      sleep: sleep.sleep,
      log,
      deleteExpired: () => {
        calls += 1;
        return Promise.resolve(0);
      },
    });

    await sleep.asleep();
    await cleanup.stop();
    expect(calls).toBe(1);
    expect(lines).toEqual([]);
  });

  it('cancels a batch in progress when stopped, without logging an error', async () => {
    const sleep = aManualSleep();
    const { lines, log } = aLog();
    let started = (): void => undefined;
    const batchStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cleanup = startIdempotencyCleanup({
      clock: createManualClock({ startEpochMs: 0 }),
      sleep: sleep.sleep,
      log,
      deleteExpired: ({ signal }) =>
        new Promise<number>((_resolve, reject) => {
          started();
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
    });

    await batchStarted;
    await cleanup.stop();
    expect(sleep.durations).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('stops, and says so, if its timer fails', async () => {
    const messages: string[] = [];
    let logged = (): void => undefined;
    const errorLogged = new Promise<void>((resolve) => {
      logged = resolve;
    });
    let calls = 0;
    const cleanup = startIdempotencyCleanup({
      clock: createManualClock({ startEpochMs: 0 }),
      sleep: () => Promise.reject(new Error('example timer fault')),
      log: {
        info: () => undefined,
        error: (_details, message) => {
          messages.push(message);
          logged();
        },
      },
      deleteExpired: () => {
        calls += 1;
        return Promise.resolve(0);
      },
    });

    await errorLogged;
    await cleanup.stop();
    expect(messages).toEqual(['idempotency cleanup stopped: its timer failed']);
    expect(calls).toBe(1);
  });
});
