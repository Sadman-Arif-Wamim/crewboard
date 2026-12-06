/** The steps of a graceful shutdown, in the order they must run. */
export interface ShutdownSteps {
  /**
   * Stops polling for new tasks and resolves once in-flight activities have finished, or have
   * been cancelled after the worker's shutdown grace time.
   */
  readonly stopWorker: () => Promise<unknown>;
  /**
   * Closes the health check. It runs after the worker stops, so that while the worker drains, the
   * health check keeps answering 503 with the worker's state rather than refusing connections.
   */
  readonly stopHealthChecks: () => Promise<unknown>;
  /** Closes the connection to Temporal, once the worker no longer uses it. */
  readonly closeConnection: () => Promise<unknown>;
  /** Exports the spans still buffered, last, so the spans of the steps above are included. */
  readonly flushTelemetry: () => Promise<unknown>;
}

export type ShutdownOutcome = 'stopped' | 'timed-out';

/**
 * Runs the shutdown steps in order: stop accepting work, drain it, close the health check and the
 * connection, then flush telemetry. Gives up after `timeoutMs`, so a stuck step cannot keep the
 * process alive forever.
 */
export async function shutDown(steps: ShutdownSteps, timeoutMs: number): Promise<ShutdownOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<ShutdownOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve('timed-out');
    }, timeoutMs);
  });
  const orderly = (async (): Promise<ShutdownOutcome> => {
    await steps.stopWorker();
    await steps.stopHealthChecks();
    await steps.closeConnection();
    await steps.flushTelemetry();
    return 'stopped';
  })();
  try {
    return await Promise.race([orderly, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
