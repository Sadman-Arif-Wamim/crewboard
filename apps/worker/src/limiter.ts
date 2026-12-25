/** Lets a few pieces of work run at once; the rest wait their turn, first come first served. */
export interface Limiter {
  /** Runs `work` once there is room. Rejects with the signal's reason if it aborts while waiting. */
  run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T>;
}

export function createLimiter(max: number): Limiter {
  let running = 0;
  const waiting: (() => void)[] = [];

  const turn = (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      if (running < max) {
        running += 1;
        resolve();
        return;
      }
      const start = () => {
        signal.removeEventListener('abort', giveUp);
        resolve();
      };
      const giveUp = () => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(signal.reason as Error);
      };
      waiting.push(start);
      signal.addEventListener('abort', giveUp, { once: true });
    });

  return {
    run: async (work, signal) => {
      await turn(signal);
      try {
        return await work();
      } finally {
        // Whoever waits longest takes this place as it is, so the count stays the same.
        const next = waiting.shift();
        if (next === undefined) {
          running -= 1;
        } else {
          next();
        }
      }
    },
  };
}
