import {
  err,
  ok,
  type Clock,
  type OrgId,
  type ProjectId,
  type Result,
  type TicketId,
} from '@crewboard/kernel';
import type { LeaseExpired } from '../lease/errors.ts';
import type { LeasedStageJob, StageJob } from '../stage-job/stage-job.ts';
import type { RunCapability } from './capability.ts';
import type { CapabilityExpired, StaleCapability, ToolNotAllowed, WrongTicket } from './errors.ts';

/** The ticket a tool call reaches for. */
export interface ToolCallResource {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
}

export interface ToolCall {
  /** As the agent named it, so possibly no tool at all. */
  readonly tool: string;
  readonly resource: ToolCallResource;
}

/** Why a tool call was refused. */
export type ToolCallRefusal =
  CapabilityExpired | ToolNotAllowed | WrongTicket | StaleCapability | LeaseExpired;

/**
 * Decides one tool call, the only place that does (ADR 0011): the capability must not have
 * expired, must allow the tool and name the ticket, and must come from the job's current lease.
 * `job` is the capability's job as it is now; a tool that writes passes the one it has locked.
 * Answers that job, for the write to go on with.
 */
export function decideToolCall(
  capability: RunCapability,
  call: ToolCall,
  job: StageJob | undefined,
  clock: Clock,
): Result<LeasedStageJob, ToolCallRefusal> {
  if (clock.nowEpochMs() >= capability.expiresAtEpochMs) {
    return err({ code: 'CapabilityExpired', message: 'The run’s capability has expired.' });
  }
  if (!capability.tools.some((tool) => tool === call.tool)) {
    return err({
      code: 'ToolNotAllowed',
      message: 'The run’s capability does not allow this tool.',
    });
  }
  const { resource } = call;
  if (
    resource.orgId !== capability.orgId ||
    resource.projectId !== capability.projectId ||
    resource.ticketId !== capability.ticketId
  ) {
    return err({ code: 'WrongTicket', message: 'The run’s capability is for another ticket.' });
  }
  if (
    job?.status !== 'leased' ||
    job.id !== capability.jobId ||
    job.lease.fencingToken !== capability.fencingToken
  ) {
    return err({
      code: 'StaleCapability',
      message: 'The lease the run’s capability was made for is no longer the job’s.',
    });
  }
  if (clock.nowEpochMs() >= job.lease.expiresAtEpochMs) {
    return err({
      code: 'LeaseExpired',
      message: 'The lease on the stage has run out.',
      expiresAtEpochMs: job.lease.expiresAtEpochMs,
    });
  }
  return ok(job);
}
