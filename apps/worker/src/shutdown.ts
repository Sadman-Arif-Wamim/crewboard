/** The steps of a graceful shutdown, in the order they must run. */
export interface ShutdownSteps {
  /**
   * Stops polling for new tasks and resolves once in-flight activities have finished, or have
   * been cancelled after the worker's shutdown grace time.
   */
  readonly stopWorker: () => Promise<unknown>;
  /** Closes the connection to Temporal, once the worker no longer uses it. */
  readonly closeConnection: () => Promise<unknown>;
}

export type ShutdownOutcome = 'stopped' | 'timed-out';

/**
 * Runs the shutdown steps in order: stop accepting work, drain it, then close the connection.
 * Gives up after `timeoutMs`, so a stuck step cannot keep the process alive forever.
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
    await steps.closeConnection();
    return 'stopped';
  })();
  try {
    return await Promise.race([orderly, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
