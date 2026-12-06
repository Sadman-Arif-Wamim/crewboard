import { Context } from '@temporalio/activity';

/** The stage of the example pipeline the activity runs. */
export type ExampleStage = 'build';

export interface StageRequest {
  /** A `TicketId`, parsed by the workflow before it reaches here. */
  readonly ticketId: string;
  readonly stage: ExampleStage;
}

export interface StageReport {
  readonly stage: ExampleStage;
  readonly outcome: 'passed';
}

export interface ExampleActivityDeps {
  /**
   * Does the stage's work. It must stop when `signal` aborts: Temporal aborts it when the
   * activity is cancelled, times out, or the worker's shutdown grace time runs out.
   */
  readonly performStage: (request: StageRequest, signal: AbortSignal) => Promise<StageReport>;
}

/**
 * The example pipeline's activities. Each activity is built from explicit dependencies, so the
 * composition root wires the real ones and tests wire their own.
 */
export function createExampleActivities(deps: ExampleActivityDeps) {
  return {
    async runStage(request: StageRequest): Promise<StageReport> {
      const context = Context.current();
      context.log.info('stage started', { stage: request.stage });
      // An early heartbeat lets Temporal notice a lost worker quickly, and delivers cancellation.
      context.heartbeat();
      const report = await deps.performStage(request, context.cancellationSignal);
      context.log.info('stage finished', { stage: request.stage, outcome: report.outcome });
      return report;
    },
  };
}

export type ExampleActivities = ReturnType<typeof createExampleActivities>;
