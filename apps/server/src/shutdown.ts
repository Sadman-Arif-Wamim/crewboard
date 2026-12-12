import { runShutdown, type ShutdownLog } from '@crewboard/kernel/system';

/** The steps of a graceful shutdown, in the order they must run. */
export interface ShutdownSteps {
  /** Stops accepting connections and waits for requests in flight to finish. */
  readonly stopServer: () => Promise<unknown>;
  /** Stops background work: the idempotency cleanup, and the live feed's listening connection. */
  readonly stopBackgroundWork: () => Promise<unknown>;
  /** Closes the database pool, once nothing can use it any more. */
  readonly closePool: () => Promise<unknown>;
  /** Exports the spans still buffered, last, so the spans of the steps above are included. */
  readonly flushTelemetry: () => Promise<unknown>;
}

export type ShutdownOutcome = 'stopped' | 'timed-out' | 'failed';

const silentLog: ShutdownLog = { info: () => undefined, error: () => undefined };

/**
 * Runs the shutdown steps in order: stop accepting work, drain it, stop background work, close
 * pools, then flush telemetry. Gives up once `timeoutMs` has passed for the whole sequence, so a
 * stuck request cannot keep the process alive forever. Each step that runs is logged once to
 * `log`, which only tests leave out.
 */
export async function shutDown(
  steps: ShutdownSteps,
  timeoutMs: number,
  log: ShutdownLog = silentLog,
): Promise<ShutdownOutcome> {
  const result = await runShutdown(
    [
      { name: 'stopServer', run: steps.stopServer },
      { name: 'stopBackgroundWork', run: steps.stopBackgroundWork },
      { name: 'closePool', run: steps.closePool },
      { name: 'flushTelemetry', run: steps.flushTelemetry },
    ],
    { graceMs: timeoutMs, log },
  );
  return result.kind;
}
