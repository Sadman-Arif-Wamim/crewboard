import { err, ok, type Clock, type OrgId, type ProjectId, type Result } from '@crewboard/kernel';
import type { LeaseExpired } from '../lease/errors.ts';
import type { LeasedStageJob, StageJob, StageJobSubject } from '../stage-job/stage-job.ts';
import type { RunCapability } from './capability.ts';
import type { CapabilityExpired, StaleCapability, ToolNotAllowed, WrongTicket } from './errors.ts';

/** The ticket or brief a tool call reaches for. */
export interface ToolCallResource {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly subject: StageJobSubject;
}

function sameSubject(a: StageJobSubject, b: StageJobSubject): boolean {
  return a.kind === 'ticket'
    ? b.kind === 'ticket' && a.ticketId === b.ticketId
    : b.kind === 'brief' && a.briefId === b.briefId;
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
 * expired, must allow the tool and name its ticket or brief, and must come from the job's current
 * lease. A ticket's capability never carries a planner's tools, nor a planner's a ticket's.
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
    !sameSubject(resource.subject, capability.subject)
  ) {
    return err({
      code: 'WrongTicket',
      message: `The run’s capability is for another ${capability.subject.kind}.`,
    });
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
