import type { StageReport, StageRequest } from './activities/example-activities.ts';

/**
 * Stands in for real stage work until runners exist: the stage passes at once. It is wired in
 * main.ts only, so the example workflow can run end to end against a real Temporal server.
 */
export function performStandInStage(
  request: StageRequest,
  signal: AbortSignal,
): Promise<StageReport> {
  signal.throwIfAborted();
  return Promise.resolve({ stage: request.stage, outcome: 'passed' });
}
