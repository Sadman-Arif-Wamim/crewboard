import {
  ArtifactId,
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
  UserId,
  type IdKind,
} from '@crewboard/kernel';
import { z } from 'zod';
import { agentTools } from '../capability/capability.ts';
import { toolCallDecisions, toolCallRefusalReasons } from '../capability/decision.ts';
import type { MembershipRole } from '../identity/sign-up.ts';
import { parseCommitId, type CommitId } from '../project/repository.ts';
import { stageJobOutcomes, stageJobReleaseReasons } from '../stage-job/stage-job.ts';
import { eventType, type EventCatalogue } from './catalogue.ts';

function id<Id>(kind: IdKind<Id>) {
  return z.custom<Id>((value) => kind.parse(value).ok, 'must be a lowercase UUIDv7');
}

/** Which edge a blocker event is about: `ticket_id` waits for `blocker_id`. */
const blockerChange = z.strictObject({
  org_id: id(OrgId),
  project_id: id(ProjectId),
  ticket_id: id(TicketId),
  blocker_id: id(TicketId),
  changed_by: id(UserId),
});

/**
 * Which runner worked on which ticket's stage, with the lease's fencing token. Stage names follow
 * the pipeline file's rule (pipeline-spec), repeated here because domain cannot import it.
 */
const stageJobFields = {
  org_id: id(OrgId),
  project_id: id(ProjectId),
  ticket_id: id(TicketId),
  run_id: id(RunId),
  job_id: id(StageJobId),
  stage: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  attempt: z.number().int().min(1),
  runner_id: id(RunnerId),
  fencing_token: z.number().int().min(1),
};

/** Which run did something through the board's tools, with the fencing token it presented. */
const agentFields = {
  org_id: id(OrgId),
  project_id: id(ProjectId),
  ticket_id: id(TicketId),
  run_id: id(RunId),
  job_id: id(StageJobId),
  fencing_token: z.number().int().min(1),
};

const membershipRole = z.enum(['owner', 'admin', 'member']) satisfies z.ZodType<MembershipRole>;

/**
 * Every event type crewboard stores, by stored name. Payloads use snake-case keys and hold IDs,
 * never personal data (ADR 0009). Strict schemas refuse unknown keys, so nothing slips in
 * beside the IDs. A new shape is a new version plus an upcaster, never an edit (ADR 0010).
 */
export const eventCatalogue = {
  'organization.created': eventType(z.strictObject({ org_id: id(OrgId), created_by: id(UserId) })),
  'member.added': eventType(
    z.strictObject({ org_id: id(OrgId), user_id: id(UserId), role: membershipRole }),
  ),
  'project.created': eventType(
    z.strictObject({ org_id: id(OrgId), project_id: id(ProjectId), created_by: id(UserId) }),
  ),
  'repository.ready': eventType(
    z.strictObject({
      org_id: id(OrgId),
      project_id: id(ProjectId),
      initial_commit: z.custom<CommitId>(
        (value) => typeof value === 'string' && parseCommitId(value).ok,
        'must be a commit ID of 40 lowercase hexadecimal digits',
      ),
    }),
  ),
  'ticket.created': eventType(
    z.strictObject({
      org_id: id(OrgId),
      project_id: id(ProjectId),
      ticket_id: id(TicketId),
      created_by: id(UserId),
    }),
  ),
  'ticket.blocker_added': eventType(blockerChange),
  'ticket.blocker_removed': eventType(blockerChange),
  'runner.paired': eventType(
    z.strictObject({ org_id: id(OrgId), runner_id: id(RunnerId), approved_by: id(UserId) }),
  ),
  'runner.revoked': eventType(
    z.strictObject({ org_id: id(OrgId), runner_id: id(RunnerId), revoked_by: id(UserId) }),
  ),
  'stage_job.claimed': eventType(z.strictObject(stageJobFields)),
  'stage_job.released': eventType(
    z.strictObject({ ...stageJobFields, reason: z.enum(stageJobReleaseReasons) }),
  ),
  'stage_job.completed': eventType(
    z.strictObject({ ...stageJobFields, outcome: z.enum(stageJobOutcomes) }),
  ),
  // `reason` says why a refused call was refused, and is null for an allowed one.
  'tool_call.decided': eventType(
    z.strictObject({
      ...agentFields,
      tool: z.enum(agentTools),
      decision: z.enum(toolCallDecisions),
      reason: z.enum(toolCallRefusalReasons).nullable(),
    }),
  ),
  'artifact.attached': eventType(z.strictObject({ ...agentFields, artifact_id: id(ArtifactId) })),
  'review.requested': eventType(z.strictObject(agentFields)),
} as const satisfies EventCatalogue;
