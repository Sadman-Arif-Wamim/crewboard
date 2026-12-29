// Briefs and the plans a planner proposes for them (ADR 0037). A person submits a brief, which a
// planner run turns into a plan; a signed-in person approves or rejects exactly the latest plan.
// Approving creates the plan's tickets and edges and makes them Ready in the caller's one
// transaction, and the pipeline starter starts those without blockers from their events.
import {
  abandonStageJob,
  approvePlan,
  checkStageJobWrite,
  failPlanning,
  graphFromEdges,
  parsePlanRejectionReason,
  queueStageJob,
  rejectPlan,
  submitBrief,
  type Brief,
  type BriefDecided,
  type BriefNotFound,
  type CommitId,
  type InvalidBriefText,
  type InvalidName,
  type InvalidPlanRejectionReason,
  type PlanProposalNotFound,
  type ProposalSuperseded,
  type RepositoryNotReady,
  type WrongJobKind,
} from '@crewboard/domain';
import {
  BriefId,
  err,
  ok,
  type CancellationSignal,
  type Clock,
  type IdGenerator,
  type OrgId,
  type PlanProposalId,
  type ProjectId,
  type Result,
  type RunId,
  type StageJobId,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import { checkPageSize, pageOf } from '../paging.ts';
import { projectNotFound, type ProjectNotFound } from '../projects/repository-ports.ts';
import { unknownJob, type FencedWrite, type FencedWriteFailure } from '../stage-jobs/stage-jobs.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import {
  briefNotFound,
  planProposalNotFound,
  type BriefReader,
  type BriefSnapshot,
  type BriefStore,
  type JobBrief,
  type PlannerStore,
} from './ports.ts';
import type { TicketKeys } from '../tickets/ticket-name.ts';

/** The stage every planner's job runs. Pipeline files never name it for a ticket's stage. */
export const plannerStage = 'plan';

export interface BriefDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Inside the write route's transaction, which also stores its idempotency record. */
  readonly store: BriefStore;
  readonly tracer: Tracer;
}

const repositoryNotReady: RepositoryNotReady = {
  code: 'RepositoryNotReady',
  message: 'The project’s repository is not ready. Submit the brief once it is.',
};

/** Submits a person's brief; the outbox hands its event to the brief's planning workflow. */
export function submitPlanBrief(
  deps: BriefDeps,
  input: {
    readonly projectId: ProjectId;
    readonly submittedBy: UserId;
    readonly title: string;
    readonly text: string;
    readonly traceId: string;
  },
): Promise<
  Result<
    { readonly brief: Brief; readonly eventSeq: number },
    ProjectNotFound | RepositoryNotReady | InvalidName | InvalidBriefText
  >
> {
  return inUseCaseSpan(deps.tracer, 'submitPlanBrief', async () => {
    const ready = await deps.store.repositoryReady(input.projectId);
    if (ready === undefined) {
      return err(projectNotFound);
    }
    if (!ready) {
      return err(repositoryNotReady);
    }
    const submitted = submitBrief(deps, {
      id: BriefId.generate(deps.ids),
      projectId: input.projectId,
      submittedBy: input.submittedBy,
      title: input.title,
      text: input.text,
    });
    if (!submitted.ok) {
      return submitted;
    }
    const { brief, event } = submitted.value;
    const recorded = await deps.store.insertBrief(brief, event, input.traceId);
    return ok({ brief, eventSeq: recorded.eventSeq });
  });
}

/** Which proposal of which brief a person decides on. */
export interface PlanDecisionInput {
  readonly projectId: ProjectId;
  readonly briefId: BriefId;
  /** The proposal the person looked at. Only the brief's latest counts. */
  readonly proposalId: PlanProposalId;
  readonly decidedBy: UserId;
  readonly traceId: string;
}

export type PlanDecisionFailure =
  ProjectNotFound | BriefNotFound | PlanProposalNotFound | BriefDecided | ProposalSuperseded;

/** The decided brief, and where its event, or the latest one, is in the log. */
export interface DecidedPlan {
  readonly brief: Brief;
  /** The tickets an approval made, in the order of the plan; none for a rejection. */
  readonly ticketIds: readonly TicketId[];
  /** The keys of the approved brief's tickets, a repeated approval's too. */
  readonly ticketKeys: TicketKeys;
  readonly eventSeq: number;
}

async function lockedProposal(store: BriefStore, input: PlanDecisionInput) {
  const brief = await store.lockBrief(input.briefId);
  if (brief?.projectId !== input.projectId) {
    return err(briefNotFound);
  }
  const proposal = await store.findProposal(brief.id, input.proposalId);
  return proposal === undefined ? err(planProposalNotFound) : ok({ brief, proposal });
}

/** Whether the brief is decided already exactly as asked, by the same person. */
function decidedAlready(brief: Brief, input: PlanDecisionInput, status: Brief['status']): boolean {
  return (
    brief.status === status &&
    (brief.status === 'approved' || brief.status === 'rejected') &&
    brief.proposalId === input.proposalId &&
    brief.decidedBy === input.decidedBy
  );
}

/**
 * Approves exactly the proposal a person looked at: creates its tickets and edges and makes them
 * Ready, recording it all in the caller's transaction. The same approval again changes nothing
 * and answers the latest `seq` (ADR 0024); a decision on an older proposal is refused.
 */
export function approveBriefPlan(
  deps: BriefDeps,
  input: PlanDecisionInput,
): Promise<Result<DecidedPlan, PlanDecisionFailure>> {
  return inUseCaseSpan(deps.tracer, 'approveBriefPlan', async () => {
    const edges = await deps.store.lockProject(input.projectId);
    if (!edges.ok) {
      return edges;
    }
    const locked = await lockedProposal(deps.store, input);
    if (!locked.ok) {
      return locked;
    }
    const { brief, proposal } = locked.value;
    if (brief.status === 'approved' && decidedAlready(brief, input, 'approved')) {
      return ok({
        ...{ brief, ticketIds: [], ticketKeys: await deps.store.ticketKeysOf(brief.ticketIds) },
        eventSeq: await deps.store.latestEventSeq(),
      });
    }
    const graph = graphFromEdges(edges.value);
    if (!graph.ok) {
      // Every stored edge passed the check under this lock, so a cycle is a fault.
      throw new Error(graph.error.message);
    }
    const approval = approvePlan(deps, brief, proposal, {
      approvedBy: input.decidedBy,
      graph: graph.value,
    });
    if (!approval.ok) {
      return approval;
    }
    const recorded = await deps.store.saveApproval(approval.value, input.traceId);
    const { brief: approved } = approval.value;
    const { ticketIds } = approved;
    return ok({
      ...{ brief: approved, ticketIds, ticketKeys: await deps.store.ticketKeysOf(ticketIds) },
      eventSeq: recorded.eventSeq,
    });
  });
}

/** Rejects exactly the proposal a person looked at, keeping their reason on the brief. Final. */
export function rejectBriefPlan(
  deps: BriefDeps,
  input: PlanDecisionInput & { readonly reason: string },
): Promise<Result<DecidedPlan, PlanDecisionFailure | InvalidPlanRejectionReason>> {
  return inUseCaseSpan(deps.tracer, 'rejectBriefPlan', async () => {
    const reason = parsePlanRejectionReason(input.reason);
    if (!reason.ok) {
      return reason;
    }
    const locked = await lockedProposal(deps.store, input);
    if (!locked.ok) {
      return locked;
    }
    const { brief, proposal } = locked.value;
    const none = { ticketIds: [], ticketKeys: new Map() };
    if (decidedAlready(brief, input, 'rejected')) {
      return ok({ brief, ...none, eventSeq: await deps.store.latestEventSeq() });
    }
    const rejected = rejectPlan(deps, brief, proposal, {
      rejectedBy: input.decidedBy,
      reason: reason.value,
    });
    if (!rejected.ok) {
      return rejected;
    }
    const recorded = await deps.store.saveRejection(
      rejected.value.brief,
      rejected.value.event,
      input.traceId,
    );
    return ok({ brief: rejected.value.brief, ...none, eventSeq: recorded.eventSeq });
  });
}

/** A brief and its latest proposal, for a member of its organization. */
export function readPlanBrief(
  deps: { readonly reader: BriefReader; readonly tracer: Tracer },
  input: { readonly orgId: OrgId; readonly projectId: ProjectId; readonly briefId: BriefId },
  signal: CancellationSignal,
): Promise<Result<BriefSnapshot, ProjectNotFound | BriefNotFound>> {
  return inUseCaseSpan(deps.tracer, 'readPlanBrief', () =>
    deps.reader.read(input.orgId, input.projectId, input.briefId, signal),
  );
}

/** One page of a project's briefs, newest first. */
export interface BriefPage {
  readonly briefs: readonly Brief[];
  /** The keys of the tickets their approvals made. */
  readonly ticketKeys: TicketKeys;
  /** The ID the next, older page starts before; absent on the last page. */
  readonly nextBeforeId?: BriefId;
  /** The organization's event log position the page was read at. */
  readonly eventSeq: number;
}

/** One page of a project's briefs, newest first, for a member of its organization. */
export function listPlanBriefs(
  deps: { readonly reader: BriefReader; readonly tracer: Tracer },
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly beforeId: BriefId | undefined;
    readonly limit: number;
  },
  signal: CancellationSignal,
): Promise<Result<BriefPage, ProjectNotFound>> {
  return inUseCaseSpan(deps.tracer, 'listPlanBriefs', async () => {
    checkPageSize(input.limit);
    const read = await deps.reader.list(
      input.orgId,
      input.projectId,
      { beforeId: input.beforeId, limit: input.limit + 1 },
      signal,
    );
    if (!read.ok) {
      return read;
    }
    const { items, nextAfterId } = pageOf(read.value.briefs, input.limit);
    return ok({
      briefs: items,
      ticketKeys: read.value.ticketKeys,
      ...(nextAfterId === undefined ? {} : { nextBeforeId: nextAfterId }),
      eventSeq: read.value.eventSeq,
    });
  });
}

const notAPlannersJob: WrongJobKind = {
  code: 'WrongJobKind',
  message: 'This job is a stage of a ticket’s pipeline; it has no brief.',
};

/**
 * The brief of a planner's job the runner holds, for its agent's prompt. Checked like a fenced
 * write, on the job as it is now, so only the lease's holder reads it; nothing is written.
 */
export function readJobBrief(
  deps: { readonly clock: Clock; readonly reader: BriefReader; readonly tracer: Tracer },
  input: FencedWrite & { readonly orgId: OrgId },
  signal: CancellationSignal,
): Promise<Result<JobBrief, FencedWriteFailure | WrongJobKind>> {
  return inUseCaseSpan(deps.tracer, 'readJobBrief', async () => {
    const found = await deps.reader.findJobWithBrief(input.orgId, input.jobId, signal);
    if (found === undefined) {
      return unknownJob();
    }
    const checked = checkStageJobWrite(found.job, deps.clock, input.claim);
    if (!checked.ok) {
      return checked;
    }
    return found.brief === undefined ? err(notAPlannersJob) : ok(found.brief);
  });
}

export interface PlannerDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Inside a transaction of the organization that owns the brief. */
  readonly store: PlannerStore;
  readonly tracer: Tracer;
}

/** A planner's attempt waits for a new job, or the brief needs no more planning. */
export type StartedPlannerAttempt =
  | { readonly kind: 'queued'; readonly jobId: StageJobId }
  | { readonly kind: 'done'; readonly status: Brief['status'] };

/**
 * Queues a job for the next attempt at planning a brief, which the attempt named by `taskToken`
 * waits for. An earlier attempt's job that is still open is abandoned first. A brief that has a
 * proposal, or has ended, needs no planner: nothing is queued.
 */
export function startPlannerAttempt(
  deps: PlannerDeps,
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly briefId: BriefId;
    readonly runId: RunId;
    /** The tip of the project's main, which the planner reads. */
    readonly baseCommit: CommitId;
    readonly taskToken: Uint8Array;
    readonly traceId: string;
  },
): Promise<Result<StartedPlannerAttempt, BriefNotFound>> {
  return inUseCaseSpan(deps.tracer, 'startPlannerAttempt', async () => {
    // The job before the brief, in the order a planner's proposal locks them.
    let previous = await deps.store.lockLatestJob(input.runId, plannerStage);
    const brief = await deps.store.lockBrief(input.briefId);
    if (brief?.projectId !== input.projectId) {
      return err(briefNotFound);
    }
    if (brief.status !== 'planning') {
      return ok({ kind: 'done', status: brief.status });
    }
    if (previous?.status === 'queued' || previous?.status === 'leased') {
      const abandoned = abandonStageJob(previous, deps.clock, 'superseded');
      await deps.store.saveAbandoned(abandoned.job, abandoned.event, input.traceId);
      previous = abandoned.job;
    }
    const { job, event } = queueStageJob(
      deps,
      {
        orgId: input.orgId,
        projectId: input.projectId,
        subject: { kind: 'brief', briefId: brief.id },
        runId: input.runId,
        stage: plannerStage,
        role: 'planner',
        baseCommit: input.baseCommit,
        baseRunId: null,
      },
      previous,
    );
    await deps.store.queueJob(
      job,
      event,
      { notes: null, taskToken: input.taskToken },
      input.traceId,
    );
    return ok({ kind: 'queued', jobId: job.id });
  });
}

/**
 * Records that every planner attempt ended without a plan. A brief that has a proposal, or has
 * ended, stays as it is, so running this twice changes nothing. A job of the planner's that is still
 * open, because no runner came for it, is abandoned.
 */
export function failBriefPlanning(
  deps: PlannerDeps,
  input: {
    readonly briefId: BriefId;
    /** The planner's run; absent from what older workflows asked. */
    readonly runId?: RunId;
    readonly traceId: string;
  },
): Promise<Result<{ readonly status: Brief['status'] }, BriefNotFound>> {
  return inUseCaseSpan(deps.tracer, 'failBriefPlanning', async () => {
    // The job before the brief, in the order a planner's proposal locks them.
    const latest =
      input.runId === undefined
        ? undefined
        : await deps.store.lockLatestJob(input.runId, plannerStage);
    const brief = await deps.store.lockBrief(input.briefId);
    if (brief === undefined) {
      return err(briefNotFound);
    }
    const failed = failPlanning(deps, brief);
    if (failed.kind === 'unchanged') {
      return ok({ status: brief.status });
    }
    if (latest?.status === 'queued' || latest?.status === 'leased') {
      const abandoned = abandonStageJob(latest, deps.clock, 'superseded');
      await deps.store.saveAbandoned(abandoned.job, abandoned.event, input.traceId);
    }
    await deps.store.saveFailedPlanning(failed.brief, failed.event, input.traceId);
    return ok({ status: failed.brief.status });
  });
}
