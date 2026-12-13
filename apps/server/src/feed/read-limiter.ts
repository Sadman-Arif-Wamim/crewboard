import type { Clock } from '@crewboard/kernel';

/**
 * Shares a few of the pool's connections between every live feed on the server, so a burst of
 * wakes, such as every stream catching up after the listener reconnects, cannot take the
 * connections requests need.
 */
export interface FeedReadLimiter {
  /**
   * Runs `work` once one of the slots is free, in the order callers arrived, and frees the slot
   * when it settles. A caller whose `signal` aborts while it waits leaves the queue, and the
   * returned promise rejects with the signal's reason. Waiting has no timeout of its own: `work`
   * starts its I/O timeout once it holds a slot.
   */
  run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T>;
}

export interface ReadLimiterLog {
  warn(details: Record<string, unknown>, message: string): void;
}

/** A saturated limiter logs at most one line per interval, with how many waits it covers. */
const slowWaitWarningIntervalMs = 60_000;

export function createReadLimiter(options: {
  readonly maxConcurrent: number;
  readonly clock: Clock;
  /** A wait at least this long counts as slow, and is reported. */
  readonly slowWaitMs: number;
  readonly log: ReadLimiterLog;
}): FeedReadLimiter {
  const { maxConcurrent, clock, slowWaitMs, log } = options;
  const queue: (() => void)[] = [];
  const slots = { inUse: 0 };
  const slowWaits: { count: number; lastWarnedAtMs: number | undefined } = {
    count: 0,
    lastWarnedAtMs: undefined,
  };

  /** Resolves true once the caller holds a slot, or false if its signal aborts first. */
  function acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) {
      return Promise.resolve(false);
    }
    if (slots.inUse < maxConcurrent && queue.length === 0) {
      slots.inUse += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = (): void => {
        signal.removeEventListener('abort', leave);
        resolve(true);
      };
      function leave(): void {
        queue.splice(queue.indexOf(grant), 1);
        resolve(false);
      }
      queue.push(grant);
      signal.addEventListener('abort', leave, { once: true });
    });
  }

  function release(): void {
    const next = queue.shift();
    if (next === undefined) {
      slots.inUse -= 1;
      return;
    }
    // The slot passes straight to the next caller, so a newcomer cannot take it first.
    next();
  }

  function noteWait(waitedMs: number): void {
    if (waitedMs < slowWaitMs) {
      return;
    }
    slowWaits.count += 1;
    const nowMs = clock.nowEpochMs();
    const last = slowWaits.lastWarnedAtMs;
    if (last !== undefined && nowMs - last < slowWaitWarningIntervalMs) {
      return;
    }
    log.warn(
      { waited_ms: waitedMs, slow_waits: slowWaits.count, max_concurrent_reads: maxConcurrent },
      'the live feed waited long for a database connection',
    );
    slowWaits.count = 0;
    slowWaits.lastWarnedAtMs = nowMs;
  }

  return {
    run: async (signal, work) => {
      const startedAtMs = clock.nowEpochMs();
      if (!(await acquire(signal))) {
        signal.throwIfAborted();
      }
      try {
        noteWait(clock.nowEpochMs() - startedAtMs);
        return await work();
      } finally {
        release();
      }
    },
  };
}
