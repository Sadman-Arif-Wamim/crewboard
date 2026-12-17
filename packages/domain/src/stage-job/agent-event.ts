import type { AgentEventPayload } from '../capability/decision.ts';
import type { LeasedStageJob } from './stage-job.ts';

/** The IDs an event of the run that holds the job's lease carries. */
export function agentEventPayload(job: LeasedStageJob): AgentEventPayload {
  return {
    orgId: job.orgId,
    projectId: job.projectId,
    ticketId: job.ticketId,
    runId: job.runId,
    jobId: job.id,
    fencingToken: job.lease.fencingToken,
  };
}
