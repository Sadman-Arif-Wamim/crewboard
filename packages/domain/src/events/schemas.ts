import {
  ArtifactId,
  BriefId,
  ImportId,
  InviteId,
  OrgId,
  PlanProposalId,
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
import { maxEnginesPerRole } from '../agent-profile/agent-profile.ts';
import { defaultRoleLimits, roleLimitsJson, runLimitRanges } from '../agent-profile/role-limits.ts';
import { toolCallDecisions, toolCallRefusalReasons } from '../capability/decision.ts';
import { parseEngineName, type EngineName } from '../engine/engine.ts';
import { maxPlanTickets } from '../plan/plan-draft.ts';
import { parseCommitId, type CommitId } from '../project/repository.ts';
import { importFailureReasons, importSources } from '../project/repository-import.ts';
import { reviewDecisionKinds } from '../review/review.ts';
import {
  stageJobAbandonReasons,
  stageJobOutcomes,
  stageJobReleaseReasons,
} from '../stage-job/stage-job.ts';
import { TicketStatus } from '../ticket/ticket.ts';
import { editedFields } from '../ticket/draft.ts';
import { eventType, type EventCatalogue } from './catalogue.ts';

function id<Id>(kind: IdKind<Id>) {
  return z.custom<Id>((value) => kind.parse(value).ok, 'must be a lowercase UUIDv7');
}

const commitId = z.custom<CommitId>(
  (value) => typeof value === 'string' && parseCommitId(value).ok,
  'must be a commit ID of 40 lowercase hexadecimal digits',
);

const engineName = z.custom<EngineName>(
  (value) => typeof value === 'string' && parseEngineName(value).ok,
  'must be an engine name',
);
const roleEngines = z.array(engineName).min(1).max(maxEnginesPerRole);
const limit = ({ min, max }: { readonly min: number; readonly max: number }) =>
  z.number().int().min(min).max(max);
const runLimits = z.strictObject({
  time_minutes: limit(runLimitRanges.timeMinutes),
  steps: limit(runLimitRanges.steps),
  output_mib: limit(runLimitRanges.outputMib),
});

/** Which invite to which organization. */
const inviteFields = { org_id: id(OrgId), invite_id: id(InviteId) };

/** Which attempt to import which project's repository. */
const importFields = {
  org_id: id(OrgId),
  project_id: id(ProjectId),
  import_id: id(ImportId),
};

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

/** Which brief an event is about. */
const briefFields = {
  org_id: id(OrgId),
  project_id: id(ProjectId),
  brief_id: id(BriefId),
};

/**
 * A payload of a job's event from version 2 on: the IDs of version 1 with its `ticket_id`, or the
 * same IDs with a `brief_id` for a planner's job (ADR 0037). A ticket's payload is unchanged, so
 * version 1 upcasts as it is.
 */
function ofTicketOrBrief<Shape extends z.ZodRawShape>(shape: Shape) {
  return z
    .strictObject({
      ...shape,
      ticket_id: id(TicketId).optional(),
      brief_id: id(BriefId).optional(),
    })
    .superRefine((payload, context) => {
      const named = [Reflect.get(payload, 'ticket_id'), Reflect.get(payload, 'brief_id')];
      if (named.filter((subject) => subject !== undefined).length !== 1) {
        context.addIssue({
          code: 'custom',
          path: ['ticket_id'],
          message: 'must name a ticket or a brief, not both',
        });
      }
    });
}

/**
 * Which attempt at a stage, without whose it is. Stage names follow the pipeline file's rule
 * (pipeline-spec), repeated here because domain cannot import it.
 */
const attemptFields = {
  org_id: id(OrgId),
  project_id: id(ProjectId),
  run_id: id(RunId),
  job_id: id(StageJobId),
  stage: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  attempt: z.number().int().min(1),
};
/** Which attempt at which ticket's stage. */
const stageAttemptFields = { ...attemptFields, ticket_id: id(TicketId) };

/** Which runner worked on the attempt, with the lease's fencing token. */
const runnerFields = {
  runner_id: id(RunnerId),
  fencing_token: z.number().int().min(1),
};
const stageJobFields = { ...stageAttemptFields, ...runnerFields };

/** Which run did something through the board's tools, with the fencing token it presented. */
const runFields = {
  org_id: id(OrgId),
  project_id: id(ProjectId),
  run_id: id(RunId),
  job_id: id(StageJobId),
  fencing_token: z.number().int().min(1),
};
const agentFields = { ...runFields, ticket_id: id(TicketId) };

const releasedFields = { reason: z.enum(stageJobReleaseReasons) };
const completedFields = { outcome: z.enum(stageJobOutcomes) };
const abandonedFields = {
  fencing_token: z.number().int().min(0),
  reason: z.enum(stageJobAbandonReasons),
};
const decisionFields = {
  decision: z.enum(toolCallDecisions),
  reason: z.enum(toolCallRefusalReasons).nullable(),
};
/**
 * The tools that `tool_call.decided` could name in its versions 1 and 2. Written out, not read from
 * the list of today's tools, so a new tool never changes what a stored event may hold.
 */
const toolsV1 = [
  'get_ticket',
  'list_dependencies',
  'post_progress',
  'attach_artifact',
  'request_review',
  'ask_human',
] as const;
const toolsV2 = [...toolsV1, 'propose_plan'] as const;

// `owner` is what sign-up stored before roles were admin and member (ADR 0041); those events stay.
const membershipRole = z.enum(['owner', 'admin', 'member']);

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
  // The one who changed or removed a member may be that member (ADR 0059).
  'member.role_changed': eventType(
    z.strictObject({
      org_id: id(OrgId),
      user_id: id(UserId),
      role: z.enum(['admin', 'member']),
      changed_by: id(UserId),
    }),
  ),
  'member.removed': eventType(
    z.strictObject({ org_id: id(OrgId), user_id: id(UserId), removed_by: id(UserId) }),
  ),
  // An invite's token and its hash are in no event (ADR 0060).
  'invite.created': eventType(z.strictObject({ ...inviteFields, created_by: id(UserId) })),
  'invite.revoked': eventType(z.strictObject({ ...inviteFields, revoked_by: id(UserId) })),
  'invite.accepted': eventType(z.strictObject({ ...inviteFields, accepted_by: id(UserId) })),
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
  // A person's attempt to import a repository (ADR 0051). One that succeeds records
  // `repository.ready`, whose commit is then the tip of the imported branch.
  'repository.import_requested': eventType(
    z.strictObject({
      ...importFields,
      source: z.enum(importSources),
      requested_by: id(UserId),
    }),
  ),
  'repository.import_failed': eventType(
    z.strictObject({ ...importFields, reason: z.enum(importFailureReasons) }),
  ),
  'ticket.created': eventType(
    z.strictObject({
      org_id: id(OrgId),
      project_id: id(ProjectId),
      ticket_id: id(TicketId),
      created_by: id(UserId),
    }),
  ),
  // Which fields a person changed, and never what they hold: that is people's text (ADR 0058).
  'ticket.edited': eventType(
    z.strictObject({
      ...ticketFields,
      edited_by: id(UserId),
      fields: z
        .array(z.enum(editedFields))
        .min(1)
        .refine((fields) => new Set(fields).size === fields.length, 'must name each field once'),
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
  // Which engines may fill each role from now on, preferred first (ADR 0043).
  // Version 2 adds what a run may use (ADR 0049): until then the default limits held.
  'agent_profile.updated': eventType(
    z.strictObject({
      org_id: id(OrgId),
      updated_by: id(UserId),
      revision: z.number().int().min(1),
      planner: roleEngines,
      builder: roleEngines,
      qa: roleEngines,
    }),
  ).next(
    z.strictObject({
      org_id: id(OrgId),
      updated_by: id(UserId),
      revision: z.number().int().min(1),
      planner: roleEngines,
      builder: roleEngines,
      qa: roleEngines,
      limits: z.strictObject({ planner: runLimits, builder: runLimits, qa: runLimits }),
    }),
    (v1) => ({ ...v1, limits: roleLimitsJson(defaultRoleLimits) }),
  ),
  // Version 2: a job works for a ticket or, as a planner's, for a brief (ADR 0037).
  'stage_job.queued': eventType(z.strictObject(stageAttemptFields)).next(
    ofTicketOrBrief(attemptFields),
    (v1) => v1,
  ),
  // Version 3 says which engine runs the job, the one name an event holds beside IDs (ADR 0043). It
  // was not recorded before, so an older claim upcasts to null.
  'stage_job.claimed': eventType(z.strictObject(stageJobFields))
    .next(ofTicketOrBrief({ ...attemptFields, ...runnerFields }), (v1) => v1)
    .next(
      ofTicketOrBrief({ ...attemptFields, ...runnerFields, engine: engineName.nullable() }),
      (v2) => ({ ...v2, engine: null }),
    ),
  'stage_job.released': eventType(z.strictObject({ ...stageJobFields, ...releasedFields })).next(
    ofTicketOrBrief({ ...attemptFields, ...runnerFields, ...releasedFields }),
    (v1) => v1,
  ),
  'stage_job.completed': eventType(z.strictObject({ ...stageJobFields, ...completedFields })).next(
    ofTicketOrBrief({ ...attemptFields, ...runnerFields, ...completedFields }),
    (v1) => v1,
  ),
  // The token is the last one granted for the job: 0 when no runner ever claimed it.
  'stage_job.abandoned': eventType(
    z.strictObject({ ...stageAttemptFields, ...abandonedFields }),
  ).next(ofTicketOrBrief({ ...attemptFields, ...abandonedFields }), (v1) => v1),
  // `reason` says why a refused call was refused, and is null for an allowed one. Version 2: a
  // planner's run calls with a brief's IDs, and its tool may be `propose_plan`. Version 3: the tool
  // may be `get_project_summary` (ADR 0055). The next new tool needs a version 4.
  'tool_call.decided': eventType(
    z.strictObject({ ...agentFields, ...decisionFields, tool: z.enum(toolsV1) }),
  )
    .next(ofTicketOrBrief({ ...runFields, ...decisionFields, tool: z.enum(toolsV2) }), (v1) => v1)
    .next(
      ofTicketOrBrief({ ...runFields, ...decisionFields, tool: z.enum(agentTools) }),
      (v2) => v2,
    ),
  'artifact.attached': eventType(z.strictObject({ ...agentFields, artifact_id: id(ArtifactId) })),
  'review.requested': eventType(z.strictObject(agentFields)),
  // A brief's words and its plans stay in their rows; events hold IDs only (ADR 0037).
  'brief.submitted': eventType(z.strictObject({ ...briefFields, submitted_by: id(UserId) })),
  'plan.proposed': eventType(
    z.strictObject({
      ...briefFields,
      proposal_id: id(PlanProposalId),
      run_id: id(RunId),
      job_id: id(StageJobId),
    }),
  ),
  'plan.approved': eventType(
    z.strictObject({
      ...briefFields,
      proposal_id: id(PlanProposalId),
      approved_by: id(UserId),
      ticket_ids: z.array(id(TicketId)).min(1).max(maxPlanTickets),
    }),
  ),
  // Why the plan was rejected is a person's words, so it stays on the brief.
  'plan.rejected': eventType(
    z.strictObject({ ...briefFields, proposal_id: id(PlanProposalId), rejected_by: id(UserId) }),
  ),
  'brief.planning_failed': eventType(z.strictObject(briefFields)),
} as const satisfies EventCatalogue;
