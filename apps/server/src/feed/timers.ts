/** The live feed's timers, injected so tests drive them without real time. */
export interface FeedTimers {
  /**
   * Calls `tick` after `firstDelayMs`, then every `intervalMs`, until the returned function is
   * called.
   */
  every(firstDelayMs: number, intervalMs: number, tick: () => void): () => void;
  /** A signal that aborts after `delayMs`. */
  deadline(delayMs: number): AbortSignal;
}

/** Node's timers, unreferenced: an open stream never keeps the process alive on its own. */
export const systemFeedTimers: FeedTimers = {
  every: (firstDelayMs, intervalMs, tick) => {
    const repeating: { timer?: NodeJS.Timeout } = {};
    const first = setTimeout(() => {
      repeating.timer = setInterval(tick, intervalMs).unref();
      tick();
    }, firstDelayMs).unref();
    return () => {
      clearTimeout(first);
      clearInterval(repeating.timer);
    };
  },
  deadline: (delayMs) => AbortSignal.timeout(delayMs),
};
