/** The steps of a graceful shutdown, in the order they must run. */
export interface ShutdownSteps {
  /** Stops accepting connections and waits for requests in flight to finish. */
  readonly stopServer: () => Promise<unknown>;
  /** Stops background loops that use the pool, such as the idempotency cleanup. */
  readonly stopBackgroundWork: () => Promise<unknown>;
  /** Closes the database pool, once nothing can use it any more. */
  readonly closePool: () => Promise<unknown>;
  /** Exports the spans still buffered, last, so the spans of the steps above are included. */
  readonly flushTelemetry: () => Promise<unknown>;
}

export type ShutdownOutcome = 'stopped' | 'timed-out';

/**
 * Runs the shutdown steps in order: stop accepting work, drain it, stop background work, close
 * pools, then flush telemetry. Gives up
 * after `timeoutMs`, so a stuck request cannot keep the process alive forever.
 */
export async function shutDown(steps: ShutdownSteps, timeoutMs: number): Promise<ShutdownOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<ShutdownOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve('timed-out');
    }, timeoutMs);
  });
  const orderly = (async (): Promise<ShutdownOutcome> => {
    await steps.stopServer();
    await steps.stopBackgroundWork();
    await steps.closePool();
    await steps.flushTelemetry();
    return 'stopped';
  })();
  try {
    return await Promise.race([orderly, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
