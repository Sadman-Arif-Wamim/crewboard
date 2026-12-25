import { runShutdown, type ShutdownLog } from '@crewboard/kernel/system';

/** The steps of a graceful shutdown, in the order they must run. */
export interface ShutdownSteps {
  /**
   * Stops the hourly cleanups, of old run progress and of what imports left, cancelling the one in
   * progress, so no query outlives the pool.
   */
  readonly stopCleanups: () => Promise<unknown>;
  /** Stops listening for outbox notifications, so nothing wakes the dispatcher while it drains. */
  readonly stopNotifications: () => Promise<unknown>;
  /**
   * Stops the outbox dispatcher, first, while the Temporal worker its consumers may use is still
   * running. Resolves once the batch in flight has finished or been aborted at the drain deadline.
   */
  readonly stopDispatcher: () => Promise<unknown>;
  /** Closes the Temporal client the outbox consumers start workflows with, once they have stopped. */
  readonly closeClient: () => Promise<unknown>;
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
  /** Closes the database pool, once nothing that queries it is still running. */
  readonly closePool: () => Promise<unknown>;
  /** Exports the spans still buffered, last, so the spans of the steps above are included. */
  readonly flushTelemetry: () => Promise<unknown>;
}

export type ShutdownOutcome = 'stopped' | 'timed-out' | 'failed';

const silentLog: ShutdownLog = { info: () => undefined, error: () => undefined };

/**
 * Runs the shutdown steps in order: stop the hourly cleanups, stop outbox notifications and the outbox dispatcher, close the
 * consumers' Temporal client, stop accepting work, drain it, close the health check, the Temporal
 * connection and the database pool, then flush telemetry. Gives up once `timeoutMs` has passed for the whole sequence,
 * so a stuck step cannot keep the process alive forever. Each step that runs is logged once to
 * `log`, which only tests leave out.
 */
export async function shutDown(
  steps: ShutdownSteps,
  timeoutMs: number,
  log: ShutdownLog = silentLog,
): Promise<ShutdownOutcome> {
  const result = await runShutdown(
    [
      { name: 'stopCleanups', run: steps.stopCleanups },
      { name: 'stopNotifications', run: steps.stopNotifications },
      { name: 'stopDispatcher', run: steps.stopDispatcher },
      { name: 'closeClient', run: steps.closeClient },
      { name: 'stopWorker', run: steps.stopWorker },
      { name: 'stopHealthChecks', run: steps.stopHealthChecks },
      { name: 'closeConnection', run: steps.closeConnection },
      { name: 'closePool', run: steps.closePool },
      { name: 'flushTelemetry', run: steps.flushTelemetry },
    ],
    { graceMs: timeoutMs, log },
  );
  return result.kind;
}
