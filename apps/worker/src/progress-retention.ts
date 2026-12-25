import type { Clock } from '@crewboard/kernel';
import { startPeriodic, type RunningPeriodic } from './periodic.ts';

// Deletes the progress entries of old jobs (ADR 0042). Every worker instance runs this loop;
// instances that pick the same jobs skip each other's locked rows, and deleting twice is harmless.

const dayMs = 86_400_000;

export interface ProgressRetentionLog {
  info(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface ProgressRetentionDeps {
  /**
   * Deletes up to `maxRows` entries of jobs that ended before `finishedBeforeMs`, and marks the
   * jobs that have none left as cleared at `clearedAtMs`.
   */
  readonly deleteBatch: (options: {
    readonly finishedBeforeMs: number;
    readonly clearedAtMs: number;
    readonly maxRows: number;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly rowsDeleted: number; readonly jobsCleared: number }>;
  readonly clock: Clock;
  /** Resolves after `durationMs`; rejects as soon as `signal` aborts. */
  readonly sleep: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly log: ProgressRetentionLog;
}

export interface ProgressRetentionOptions {
  /** Jobs that ended more than this many days ago lose their progress. */
  readonly retentionDays: number;
  /** The wait between runs. Defaults to one hour. */
  readonly intervalMs?: number;
  /** Entries deleted per statement, so no statement holds locks for long. Defaults to 1,000. */
  readonly batchSize?: number;
  /** Batches per run at most; the rest waits for the next run. Defaults to 100. */
  readonly maxBatchesPerRun?: number;
  /** The longest one batch may take. Defaults to 30 seconds. */
  readonly batchTimeoutMs?: number;
}

/** What one run did. */
export interface ProgressRetentionRun {
  readonly rowsDeleted: number;
  readonly jobsCleared: number;
}

/**
 * One run: deletes in batches until a batch does nothing or the run's limit is reached.
 */
export async function pruneOldRunProgress(
  deps: Pick<ProgressRetentionDeps, 'deleteBatch' | 'clock'>,
  options: Required<Omit<ProgressRetentionOptions, 'intervalMs'>> & {
    readonly signal: AbortSignal;
  },
): Promise<ProgressRetentionRun> {
  const nowMs = deps.clock.nowEpochMs();
  const finishedBeforeMs = nowMs - options.retentionDays * dayMs;
  let rowsDeleted = 0;
  let jobsCleared = 0;
  for (let batch = 0; batch < options.maxBatchesPerRun; batch += 1) {
    const done = await deps.deleteBatch({
      finishedBeforeMs,
      clearedAtMs: nowMs,
      maxRows: options.batchSize,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.batchTimeoutMs)]),
    });
    rowsDeleted += done.rowsDeleted;
    jobsCleared += done.jobsCleared;
    if (done.rowsDeleted + done.jobsCleared === 0) {
      break;
    }
  }
  return { rowsDeleted, jobsCleared };
}

/** Starts the loop: one run now, then one every `intervalMs`, until stopped. */
export function startProgressRetention(
  deps: ProgressRetentionDeps,
  options: ProgressRetentionOptions,
): RunningPeriodic {
  const intervalMs = options.intervalMs ?? 60 * 60 * 1_000;
  const runOptions = {
    retentionDays: options.retentionDays,
    batchSize: options.batchSize ?? 1_000,
    maxBatchesPerRun: options.maxBatchesPerRun ?? 100,
    batchTimeoutMs: options.batchTimeoutMs ?? 30_000,
  };
  return startPeriodic(
    {
      run: async (signal) => {
        const run = await pruneOldRunProgress(deps, { ...runOptions, signal });
        if (run.rowsDeleted + run.jobsCleared > 0) {
          deps.log.info(
            { rows_deleted: run.rowsDeleted, jobs_cleared: run.jobsCleared },
            'deleted old run progress',
          );
        }
      },
      sleep: deps.sleep,
      log: deps.log,
    },
    // Operators alert on this name's failures repeating (ADR 0042).
    { name: 'progress retention', intervalMs },
  );
}
