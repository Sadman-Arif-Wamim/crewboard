import type { Clock } from '@crewboard/kernel';

// Removes expired idempotency records (ADR 0018). Every server instance runs this loop; deleting
// the same expired rows twice is harmless. A Temporal schedule in the worker replaces it later.

export interface IdempotencyCleanupLog {
  info(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface IdempotencyCleanupDeps {
  /** Deletes up to `maxRows` records that expired at or before `expiredBeforeMs`; returns how many. */
  readonly deleteExpired: (options: {
    readonly expiredBeforeMs: number;
    readonly maxRows: number;
    readonly signal: AbortSignal;
  }) => Promise<number>;
  readonly clock: Clock;
  /** Resolves after `durationMs`; rejects as soon as `signal` aborts. */
  readonly sleep: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly log: IdempotencyCleanupLog;
}

export interface IdempotencyCleanupOptions {
  /** The wait between runs. Defaults to one hour. */
  readonly intervalMs?: number;
  /** Records deleted per statement, so no statement holds locks for long. Defaults to 1,000. */
  readonly batchSize?: number;
  /** Batches per run at most; the rest waits for the next run. Defaults to 100. */
  readonly maxBatchesPerRun?: number;
  /** The longest one batch may take. Defaults to 30 seconds. */
  readonly batchTimeoutMs?: number;
}

export interface RunningCleanup {
  /** Stops the loop, cancelling a batch in progress, and resolves once it has stopped. */
  stop(): Promise<void>;
}

/**
 * One run: deletes expired records in batches until a batch comes back short or the run's limit
 * is reached. Returns how many records it deleted.
 */
export async function cleanUpExpiredIdempotencyRecords(
  deps: Pick<IdempotencyCleanupDeps, 'deleteExpired' | 'clock'>,
  options: Required<Omit<IdempotencyCleanupOptions, 'intervalMs'>> & {
    readonly signal: AbortSignal;
  },
): Promise<number> {
  const expiredBeforeMs = deps.clock.nowEpochMs();
  let total = 0;
  for (let batch = 0; batch < options.maxBatchesPerRun; batch += 1) {
    const deleted = await deps.deleteExpired({
      expiredBeforeMs,
      maxRows: options.batchSize,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.batchTimeoutMs)]),
    });
    total += deleted;
    if (deleted < options.batchSize) {
      break;
    }
  }
  return total;
}

/** Starts the cleanup loop: one run now, then one every `intervalMs`, until stopped. */
export function startIdempotencyCleanup(
  deps: IdempotencyCleanupDeps,
  options: IdempotencyCleanupOptions = {},
): RunningCleanup {
  const intervalMs = options.intervalMs ?? 60 * 60 * 1_000;
  const runOptions = {
    batchSize: options.batchSize ?? 1_000,
    maxBatchesPerRun: options.maxBatchesPerRun ?? 100,
    batchTimeoutMs: options.batchTimeoutMs ?? 30_000,
  };
  const stopping = new AbortController();
  const { signal } = stopping;
  // A function, not `signal.aborted` inline: stop() changes it while the loop awaits, which
  // narrowing cannot see.
  const isStopping = (): boolean => signal.aborted;

  const loop = (async (): Promise<void> => {
    while (!isStopping()) {
      try {
        const deleted = await cleanUpExpiredIdempotencyRecords(deps, { ...runOptions, signal });
        if (deleted > 0) {
          deps.log.info({ deleted }, 'deleted expired idempotency records');
        }
      } catch (error) {
        // Stopping cancels a batch in progress; that is not a failure.
        if (!isStopping()) {
          deps.log.error({ err: error }, 'idempotency cleanup failed; retrying at the next run');
        }
      }
      if (isStopping()) {
        return;
      }
      try {
        await deps.sleep(intervalMs, signal);
      } catch (error) {
        // An abort ends the wait early, and the loop condition then stops the loop. Any other
        // failure would make the loop spin without waiting, so it stops instead.
        if (!isStopping()) {
          deps.log.error({ err: error }, 'idempotency cleanup stopped: its timer failed');
          return;
        }
      }
    }
  })();

  return {
    stop: async () => {
      stopping.abort();
      await loop;
    },
  };
}
