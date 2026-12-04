/** The steps of a graceful shutdown, in the order they must run. */
export interface ShutdownSteps {
  /** Stops accepting connections and waits for requests in flight to finish. */
  readonly stopServer: () => Promise<unknown>;
  /** Closes the database pool, once nothing can use it any more. */
  readonly closePool: () => Promise<unknown>;
}

export type ShutdownOutcome = 'stopped' | 'timed-out';

/**
 * Runs the shutdown steps in order: stop accepting work, drain it, then close pools. Gives up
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
    await steps.closePool();
    return 'stopped';
  })();
  try {
    return await Promise.race([orderly, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
