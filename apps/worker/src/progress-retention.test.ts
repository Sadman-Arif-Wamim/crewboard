import { createManualClock } from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import {
  pruneOldRunProgress,
  startProgressRetention,
  type ProgressRetentionDeps,
} from './progress-retention.ts';

const dayMs = 86_400_000;
const nowMs = 1_800_000_000_000;
const options = {
  retentionDays: 180,
  batchSize: 1_000,
  maxBatchesPerRun: 5,
  batchTimeoutMs: 30_000,
  signal: new AbortController().signal,
};

interface Call {
  readonly finishedBeforeMs: number;
  readonly clearedAtMs: number;
  readonly maxRows: number;
}

/** A deleteBatch that answers with the given results in turn, then with nothing done. */
function batches(results: readonly { rowsDeleted: number; jobsCleared: number }[]) {
  const calls: Call[] = [];
  const deleteBatch: ProgressRetentionDeps['deleteBatch'] = (call) => {
    calls.push({
      finishedBeforeMs: call.finishedBeforeMs,
      clearedAtMs: call.clearedAtMs,
      maxRows: call.maxRows,
    });
    return Promise.resolve(results[calls.length - 1] ?? { rowsDeleted: 0, jobsCleared: 0 });
  };
  return { calls, deleteBatch };
}

describe('pruneOldRunProgress', () => {
  it('deletes what ended before the retention period, counted back from now', async () => {
    const { calls, deleteBatch } = batches([]);
    await pruneOldRunProgress(
      { deleteBatch, clock: createManualClock({ startEpochMs: nowMs }) },
      options,
    );
    expect(calls).toEqual([
      { finishedBeforeMs: nowMs - 180 * dayMs, clearedAtMs: nowMs, maxRows: 1_000 },
    ]);
  });

  it('keeps going while a batch does something, and stops at the first that does nothing', async () => {
    const { calls, deleteBatch } = batches([
      { rowsDeleted: 1_000, jobsCleared: 0 },
      { rowsDeleted: 0, jobsCleared: 40 },
      { rowsDeleted: 7, jobsCleared: 1 },
    ]);
    const run = await pruneOldRunProgress(
      { deleteBatch, clock: createManualClock({ startEpochMs: nowMs }) },
      options,
    );
    expect(run).toEqual({ rowsDeleted: 1_007, jobsCleared: 41 });
    expect(calls).toHaveLength(4);
  });

  it('leaves the rest to the next run when it reaches its batch limit', async () => {
    const { calls, deleteBatch } = batches(
      Array.from({ length: 10 }, () => ({ rowsDeleted: 1_000, jobsCleared: 0 })),
    );
    await pruneOldRunProgress(
      { deleteBatch, clock: createManualClock({ startEpochMs: nowMs }) },
      options,
    );
    expect(calls).toHaveLength(5);
  });
});

function aLog() {
  const lines: { level: string; message: string }[] = [];
  return {
    lines,
    log: {
      info: (_details: Record<string, unknown>, message: string) => {
        lines.push({ level: 'info', message });
      },
      error: (_details: Record<string, unknown>, message: string) => {
        lines.push({ level: 'error', message });
      },
    },
  };
}

describe('startProgressRetention', () => {
  it('runs at once, again after the interval, and reports what it deleted', async () => {
    const { log, lines } = aLog();
    const durations: number[] = [];
    let runs = 0;
    let release = (): void => undefined;
    const secondRun = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = startProgressRetention(
      {
        deleteBatch: () => {
          runs += 1;
          if (runs === 3) {
            release();
          }
          return Promise.resolve(
            runs === 1 ? { rowsDeleted: 5, jobsCleared: 1 } : { rowsDeleted: 0, jobsCleared: 0 },
          );
        },
        clock: createManualClock({ startEpochMs: nowMs }),
        sleep: (durationMs) => {
          durations.push(durationMs);
          return Promise.resolve();
        },
        log,
      },
      { retentionDays: 30, maxBatchesPerRun: 2 },
    );
    await secondRun;
    await running.stop();
    expect(durations[0]).toBe(3_600_000);
    expect(lines[0]).toEqual({ level: 'info', message: 'deleted old run progress' });
  });

  it('logs a failure once per run and tries again at the next', async () => {
    const { log, lines } = aLog();
    let attempts = 0;
    let release = (): void => undefined;
    const twice = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = startProgressRetention(
      {
        deleteBatch: () => {
          attempts += 1;
          if (attempts === 2) {
            release();
          }
          return Promise.reject(new Error('the database is down'));
        },
        clock: createManualClock({ startEpochMs: nowMs }),
        sleep: () => Promise.resolve(),
        log,
      },
      { retentionDays: 30 },
    );
    await twice;
    await running.stop();
    expect(lines.filter((line) => line.level === 'error').map((line) => line.message)[0]).toBe(
      'progress retention failed; retrying at the next run',
    );
  });

  it('stops, cancelling the wait, without logging a failure', async () => {
    const { log, lines } = aLog();
    let sleeping = (): void => undefined;
    const asleep = new Promise<void>((resolve) => {
      sleeping = resolve;
    });
    const running = startProgressRetention(
      {
        deleteBatch: () => Promise.resolve({ rowsDeleted: 0, jobsCleared: 0 }),
        clock: createManualClock({ startEpochMs: nowMs }),
        sleep: (_durationMs, signal) =>
          new Promise<void>((_resolve, reject) => {
            sleeping();
            signal.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          }),
        log,
      },
      { retentionDays: 30 },
    );
    await asleep;
    await running.stop();
    expect(lines).toEqual([]);
  });
});
