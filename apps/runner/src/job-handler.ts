import type { StageJobOutcome } from '@crewboard/domain';
import type { ClaimedJob } from './api.ts';

/** How a job's run ended: finished with an outcome, or stopped before finishing. */
export type JobResult =
  { readonly kind: 'finished'; readonly outcome: StageJobOutcome } | { readonly kind: 'stopped' };

/**
 * Runs the stage a job names. The claim loop owns the lease: it renews it while `run` works, and
 * completes or releases the job by what `run` answers. `signal` aborts when the lease is lost or
 * the runner is stopping; `run` should then stop soon and answer `stopped`, or finish if it can.
 */
export interface JobHandler {
  run(job: ClaimedJob, signal: AbortSignal): Promise<JobResult>;
}

export interface PlaceholderLog {
  warn(details: Record<string, unknown>, message: string): void;
}

/**
 * Stands in until runners can run agents (P1-25): fails every job at once, so its ticket's
 * pipeline moves on instead of waiting for a lease to run out.
 */
export function cannotRunAgentsYet(log: PlaceholderLog): JobHandler {
  return {
    run: (job) => {
      log.warn(
        { job_id: job.id, ticket_id: job.ticketId, stage: job.stage },
        'this runner cannot run agents yet, so the job fails',
      );
      return Promise.resolve({ kind: 'finished', outcome: 'failed' });
    },
  };
}
