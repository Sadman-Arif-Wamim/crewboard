import type { StageJobResult } from '@crewboard/domain';
import type { ClaimedJob } from './api.ts';

/** How a job's run ended: finished with a result, or stopped before finishing. */
export type JobResult =
  { readonly kind: 'finished'; readonly result: StageJobResult } | { readonly kind: 'stopped' };

/**
 * Runs the stage a job names. The claim loop owns the lease: it renews it while `run` works, and
 * completes or releases the job by what `run` answers. `signal` aborts when the lease is lost or
 * the runner is stopping; `run` should then stop soon and answer `stopped`, or finish if it can.
 */
export interface JobHandler {
  run(job: ClaimedJob, signal: AbortSignal): Promise<JobResult>;
}
