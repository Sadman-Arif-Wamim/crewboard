import {
  ArtifactId,
  OrgId,
  ProjectId,
  ReviewId,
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
import { reviewDecisionKinds } from '../review/review.ts';
import {
  stageJobAbandonReasons,
  stageJobOutcomes,
  stageJobReleaseReasons,
} from '../stage-job/stage-job.ts';
import { TicketStatus } from '../ticket/ticket.ts';
import { eventType, type EventCatalogue } from './catalogue.ts';

function id<Id>(kind: IdKind<Id>) {
  return z.custom<Id>((value) => kind.parse(value).ok, 'must be a lowercase UUIDv7');
}

const commitId = z.custom<CommitId>(
  (value) => typeof value === 'string' && parseCommitId(value).ok,
  'must be a commit ID of 40 lowercase hexadecimal digits',
);

/** Which edge a blocker event is about: `ticket_id` waits for `blocker_id`. */
const blockerChange = z.strictObject({
  org_id: id(OrgId),
  project_id: id(ProjectId),
  ticket_id: id(TicketId),
  blocker_id: id(TicketId),
  changed_by: id(UserId),
});

/** Which ticket changed status. */
const ticketFields = {
  org_id: id(OrgId),
  project_id: id(ProjectId),
  ticket_id: id(TicketId),
};
const ticketChange = z.strictObject(ticketFields);
const ticketRunFields = { ...ticketFields, run_id: id(RunId) };
/** A status change that starts a new run. */
const ticketRunChange = z.strictObject(ticketRunFields);

/**
 * Which attempt at which ticket's stage. Stage names follow the pipeline file's rule
 * (pipeline-spec), repeated here because domain cannot import it.
 */
const stageAttemptFields = {
  ...ticketFields,
  run_id: id(RunId),
  job_id: id(StageJobId),
  stage: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  attempt: z.number().int().min(1),
};

/** Which runner worked on the attempt, with the lease's fencing token. */
const stageJobFields = {
  ...stageAttemptFields,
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
      initial_commit: commitId,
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
  'ticket.marked_ready': eventType(ticketChange),
  'ticket.started': eventType(ticketRunChange),
  'ticket.submitted_for_qa': eventType(ticketRunChange),
  'ticket.passed_qa': eventType(ticketChange),
  'ticket.failed_qa': eventType(ticketRunChange),
  'ticket.submitted_for_review': eventType(ticketChange),
  'ticket.work_resumed': eventType(ticketRunChange),
  'ticket.approved': eventType(z.strictObject({ ...ticketFields, approved_by: id(UserId) })),
  // Every ticket that reaches Done records this last, after its merge if its pipeline has one.
  'ticket.done': eventType(ticketChange),
  'ticket.changes_requested': eventType(ticketRunChange),
  // `run_id` is the run whose approved commit was merged into the project's main.
  'ticket.merged': eventType(
    z.strictObject({ ...ticketRunFields, approved_commit: commitId, merge_commit: commitId }),
  ),
  // What conflicted quotes the repository's files, so it stays beside the merge. `run_id` is the
  // new build run.
  'ticket.merge_conflicted': eventType(ticketRunChange),
  // A pipeline waits for a person's decision on exactly `commit`. `run_id` is the run whose branch
  // holds it, null when no run changed anything yet.
  'ticket.review_opened': eventType(
    z.strictObject({
      ...ticketFields,
      review_id: id(ReviewId),
      run_id: id(RunId).nullable(),
      commit: commitId,
    }),
  ),
  // A person's comment is their words, so it stays beside the review.
  'ticket.review_decided': eventType(
    z.strictObject({
      ...ticketFields,
      review_id: id(ReviewId),
      commit: commitId,
      decision: z.enum(reviewDecisionKinds),
      decided_by: id(UserId),
    }),
  ),
  'ticket.review_closed': eventType(z.strictObject({ ...ticketFields, review_id: id(ReviewId) })),
  // Why it was blocked is free text, so it stays on the ticket.
  'ticket.blocked': eventType(z.strictObject({ ...ticketFields, from: z.enum(TicketStatus) })),
  'ticket.unblocked': eventType(ticketChange),
  'runner.paired': eventType(
    z.strictObject({ org_id: id(OrgId), runner_id: id(RunnerId), approved_by: id(UserId) }),
  ),
  'runner.revoked': eventType(
    z.strictObject({ org_id: id(OrgId), runner_id: id(RunnerId), revoked_by: id(UserId) }),
  ),
  'stage_job.queued': eventType(z.strictObject(stageAttemptFields)),
  'stage_job.claimed': eventType(z.strictObject(stageJobFields)),
  'stage_job.released': eventType(
    z.strictObject({ ...stageJobFields, reason: z.enum(stageJobReleaseReasons) }),
  ),
  'stage_job.completed': eventType(
    z.strictObject({ ...stageJobFields, outcome: z.enum(stageJobOutcomes) }),
  ),
  // The token is the last one granted for the job: 0 when no runner ever claimed it.
  'stage_job.abandoned': eventType(
    z.strictObject({
      ...stageAttemptFields,
      fencing_token: z.number().int().min(0),
      reason: z.enum(stageJobAbandonReasons),
    }),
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
