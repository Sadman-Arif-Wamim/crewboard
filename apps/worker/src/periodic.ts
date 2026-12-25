export interface PeriodicDeps {
  /** One run. Its failure is logged, and the next run tries again. */
  readonly run: (signal: AbortSignal) => Promise<void>;
  /** Resolves after `durationMs`; rejects as soon as `signal` aborts. */
  readonly sleep: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly log: { error(details: Record<string, unknown>, message: string): void };
}

export interface RunningPeriodic {
  /** Stops the loop, cancelling a run in progress, and resolves once it has stopped. */
  stop(): Promise<void>;
}

/** Starts a loop: one run now, then one every `intervalMs`, until stopped. */
export function startPeriodic(
  deps: PeriodicDeps,
  options: {
    /** What the log calls it. Operators alert on `<name> failed` repeating. */
    readonly name: string;
    readonly intervalMs: number;
  },
): RunningPeriodic {
  const stopping = new AbortController();
  const { signal } = stopping;
  // A function, not `signal.aborted` inline: stop() changes it while the loop awaits, which
  // narrowing cannot see.
  const isStopping = (): boolean => signal.aborted;

  const loop = (async (): Promise<void> => {
    while (!isStopping()) {
      try {
        await deps.run(signal);
      } catch (error) {
        // Stopping cancels a run in progress; that is not a failure.
        if (!isStopping()) {
          deps.log.error({ err: error }, `${options.name} failed; retrying at the next run`);
        }
      }
      if (isStopping()) {
        return;
      }
      try {
        await deps.sleep(options.intervalMs, signal);
      } catch (error) {
        // An abort ends the wait early, and the loop condition then stops the loop. Any other
        // failure would make the loop spin without waiting, so it stops instead.
        if (!isStopping()) {
          deps.log.error({ err: error }, `${options.name} stopped: its timer failed`);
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
