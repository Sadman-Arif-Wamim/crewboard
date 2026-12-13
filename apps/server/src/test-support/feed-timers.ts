import type { FeedTimers } from '../feed/timers.ts';

/** Feed timers that run only when a test moves time forward. */
export interface ManualFeedTimers extends FeedTimers {
  /** Moves time forward, running every tick and deadline due by then, in time order. */
  advanceMs(durationMs: number): void;
  /** How many repeating timers are still running. */
  readonly repeating: number;
}

interface Scheduled {
  atMs: number;
  readonly fire: () => void;
  readonly intervalMs: number | undefined;
}

export function createManualFeedTimers(): ManualFeedTimers {
  const now = { ms: 0 };
  const scheduled = new Set<Scheduled>();
  const nextDue = (untilMs: number): Scheduled | undefined =>
    [...scheduled].filter((timer) => timer.atMs <= untilMs).sort((a, b) => a.atMs - b.atMs)[0];

  return {
    every: (firstDelayMs, intervalMs, tick) => {
      const timer: Scheduled = { atMs: now.ms + firstDelayMs, fire: tick, intervalMs };
      scheduled.add(timer);
      return () => {
        scheduled.delete(timer);
      };
    },
    deadline: (delayMs) => {
      const controller = new AbortController();
      scheduled.add({
        atMs: now.ms + delayMs,
        fire: () => {
          controller.abort(new Error('Example deadline passed.'));
        },
        intervalMs: undefined,
      });
      return controller.signal;
    },
    advanceMs: (durationMs) => {
      const untilMs = now.ms + durationMs;
      for (let timer = nextDue(untilMs); timer !== undefined; timer = nextDue(untilMs)) {
        now.ms = timer.atMs;
        if (timer.intervalMs === undefined) {
          scheduled.delete(timer);
        } else {
          timer.atMs += timer.intervalMs;
        }
        timer.fire();
      }
      now.ms = untilMs;
    },
    get repeating() {
      return [...scheduled].filter((timer) => timer.intervalMs !== undefined).length;
    },
  };
}
