import { runShutdown, type ShutdownLog } from '@crewboard/kernel/system';

/** The steps of a graceful shutdown, in the order they must run. */
export interface ShutdownSteps {
  /**
   * Claims nothing more, and resolves once the job in flight has been completed, if it finished,
   * or released for another runner, if not.
   */
  readonly stopClaiming: () => Promise<unknown>;
  /** Exports the spans still buffered, last, so the spans of the step above are included. */
  readonly flushTelemetry: () => Promise<unknown>;
}

export type ShutdownOutcome = 'stopped' | 'timed-out' | 'failed';

const silentLog: ShutdownLog = { info: () => undefined, error: () => undefined };

/**
 * Stops claiming and settles the job in flight, then flushes telemetry, through the shared
 * shutdown helper. Gives up once `timeoutMs` has passed, so a stuck step cannot keep the process
 * alive; a job left unsettled then is claimed by another runner once its lease runs out.
 */
export async function shutDown(
  steps: ShutdownSteps,
  timeoutMs: number,
  log: ShutdownLog = silentLog,
): Promise<ShutdownOutcome> {
  const result = await runShutdown(
    [
      { name: 'stopClaiming', run: steps.stopClaiming },
      { name: 'flushTelemetry', run: steps.flushTelemetry },
    ],
    { graceMs: timeoutMs, log },
  );
  return result.kind;
}
