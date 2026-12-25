// Takes one ticket through its project's pipeline (ADR 0033). Deterministic, like every workflow
// (ADR 0004): git, Postgres and the runners are reached only through activities, and time only
// through timers. The ticket's status changes only in the application's use cases, which the
// activities call (architecture rule 1).
import type { PipelineRole, TicketPosition } from '@crewboard/app';
import { attemptTimeoutMs, type CommitId } from '@crewboard/domain';
import {
  assertNever,
  createIdGenerator,
  OrgId,
  ProjectId,
  ReviewId,
  TicketId,
  UserId,
  type IdGenerator,
  type Result,
  type RunId,
  type StageJobId,
} from '@crewboard/kernel';
import {
  ActivityFailure,
  ApplicationFailure,
  condition,
  defineSignal,
  patched,
  proxyActivities,
  setHandler,
  TimeoutFailure,
  uuid4,
  workflowInfo,
} from '@temporalio/workflow';
import type {
  PipelineActivities,
  SettledMerge,
  TicketRef,
} from '../activities/pipeline-activities.ts';
import { stageFailureWords } from '../pipelines/failure-words.ts';
import type {
  PlannedAgentStage,
  PlannedHumanStage,
  PlannedMergeStage,
  PlannedStage,
  StageReport,
} from '../pipelines/planned-stages.ts';
import { separateWaitPatch, waitedOutWords, withinWait } from './stage-wait.ts';

/** What starts a ticket's pipeline: plain JSON, parsed here. */
export interface TicketPipelineInput {
  readonly orgId: string;
  readonly projectId: string;
  readonly ticketId: string;
  /** Recorded on every event the pipeline causes. */
  readonly traceId: string;
}

export type TicketPipelineResult =
  | { readonly kind: 'done' }
  | { readonly kind: 'blocked'; readonly reason: string }
  /** Something else moved the ticket, so the pipeline left it alone; `code` is the refusal's. */
  | { readonly kind: 'stopped'; readonly code: string };

/**
 * A person's decision at a human stage, on the commit they looked at. Only workflows started before
 * review records (ADR 0036) wait for it; no route ever sent it.
 */
export interface StageDecision {
  readonly stage: string;
  /** Counts only while this is the ticket's latest work, so it can never pass newer work. */
  readonly commit: string;
  readonly decision: 'approve' | 'request_changes';
  readonly reviewerId: string;
}

export const decideStageSignal = defineSignal<[StageDecision]>('decideStage');

/**
 * A person's decision on a review the pipeline opened (ADR 0036), as the outbox delivers it: at
 * least once. IDs only; a comment stays in Postgres, out of the workflow's history.
 */
export interface ReviewDecision {
  readonly reviewId: string;
  readonly decision: 'approved' | 'changes_requested';
  readonly reviewerId: string;
}

export const reviewDecidedSignal = defineSignal<[ReviewDecision]>('reviewDecided');

/** Human stages open a review record and wait for its decision (ADR 0036). */
export const reviewRecordsPatch = 'review-records';

/** How many times in a row QA may send a ticket back before a person has to look. */
export const maxQaReturns = 3;

/** Where the ticket's work stands, and the run whose branch holds it; null when `main` does. */
interface WorkBase {
  readonly commit: CommitId;
  readonly runId: RunId | null;
}

/** A person's approval, of the work as it stood then. New work needs a new one. */
interface Approval {
  readonly commit: CommitId;
  readonly reviewer: UserId;
}

const boardRetry = {
  initialInterval: '1 second',
  backoffCoefficient: 2,
  maximumInterval: '1 minute',
} as const;

// A fault, such as Postgres being away, is retried for as long as it lasts: a ticket must not be
// left in a stage its pipeline has finished. Refusals are thrown as non-retryable.
const { enterTicketStage, finishTicket, blockTicket, openReview, readStageWait } =
  proxyActivities<PipelineActivities>({
    startToCloseTimeout: '30 seconds',
    retry: boardRetry,
  });
const { giveUpMerge } = proxyActivities<PipelineActivities>({
  startToCloseTimeout: '5 minutes',
  retry: boardRetry,
});
const { preparePipeline } = proxyActivities<PipelineActivities>({
  scheduleToCloseTimeout: '1 hour',
  startToCloseTimeout: '2 minutes',
  retry: boardRetry,
});

/** Ends the pipeline by blocking the ticket. Thrown and caught only within this file. */
class Blocked extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

function parsed<T>(result: Result<T, { readonly code: string; readonly message: string }>): T {
  if (!result.ok) {
    throw ApplicationFailure.nonRetryable(result.error.message, result.error.code);
  }
  return result.value;
}

/** Why the use cases refuse to move a ticket: it is not where its pipeline left it. */
const refusals: ReadonlySet<string> = new Set([
  'TicketNotFound',
  'TicketMoved',
  'BlockersNotDone',
  'InvalidTransition',
  'RunSuperseded',
]);

/** The refusal an activity failed with; undefined for any other error. */
function refusalOf(error: unknown): string | undefined {
  const cause = error instanceof ActivityFailure ? error.cause : undefined;
  const type = cause instanceof ApplicationFailure ? (cause.type ?? undefined) : undefined;
  return type !== undefined && refusals.has(type) ? type : undefined;
}

/**
 * IDs the workflow makes itself, UUIDv7s like every other: the workflow's start time, and randomness
 * from Temporal's `uuid4`, which a replay repeats exactly.
 */
function workflowIds(): IdGenerator {
  const startedAtEpochMs = workflowInfo().startTime.getTime();
  return createIdGenerator(
    { nowEpochMs: () => startedAtEpochMs },
    { nextUint32: () => Number.parseInt(uuid4().replaceAll('-', '').slice(0, 8), 16) },
  );
}

/** The pipeline the ticket starts with, and the commit its work starts from. */
async function prepare(ticket: TicketRef) {
  const { orgId, projectId } = ticket;
  try {
    const pipeline = await preparePipeline({ orgId, projectId });
    if (pipeline.kind === 'invalid') {
      throw new Blocked(pipeline.reason);
    }
    return pipeline;
  } catch (error) {
    if (error instanceof ActivityFailure) {
      throw new Blocked('crewboard could not read the project’s repository.');
    }
    throw error;
  }
}

/** A stage's retry policy, as Temporal takes it. */
function retryOf(retry: PlannedAgentStage['retry']) {
  return {
    maximumAttempts: retry.maxAttempts,
    initialInterval: retry.initialIntervalSeconds * 1_000,
    backoffCoefficient: retry.backoffCoefficient,
    maximumInterval: retry.maxIntervalSeconds * 1_000,
  };
}

/** How many attempts failed: all the policy allows, or one that no other could better. */
function failedAttempts(error: ActivityFailure, retry: PlannedAgentStage['retry']): number {
  return error.retryState === 'MAXIMUM_ATTEMPTS_REACHED' ? retry.maxAttempts : 1;
}

/**
 * Runs a stage's attempts; a stage that fails them all, or that no runner takes in time, blocks the
 * ticket.
 */
async function runStage(
  ticket: TicketRef,
  stage: PlannedAgentStage,
  work: {
    readonly runId: RunId;
    readonly base: WorkBase;
    readonly returnedBy: StageJobId | null;
    readonly changesRequestedIn?: ReviewId;
    readonly conflictedRun?: RunId;
  },
): Promise<StageReport> {
  const { retry, timeoutMs, name, role } = stage;
  // The wait is the timer's to end, and the run its runner's: this only ends what both missed.
  const waitMs =
    stage.waitMs !== undefined && patched(separateWaitPatch) ? stage.waitMs : undefined;
  const { runAgentStage } = proxyActivities<PipelineActivities>({
    startToCloseTimeout: waitMs === undefined ? timeoutMs : attemptTimeoutMs(waitMs),
    retry: retryOf(retry),
  });
  const attempts = () => runAgentStage({ ...ticket, ...work, stage: name, role });
  try {
    if (waitMs === undefined) {
      return await attempts();
    }
    const { orgId } = ticket;
    const ended = await withinWait(
      waitMs,
      () => readStageWait({ orgId, runId: work.runId, stage: name }),
      attempts,
    );
    if (ended.kind === 'waited-out') {
      throw new Blocked(waitedOutWords(name, waitMs, ended.engines));
    }
    return ended.value;
  } catch (error) {
    if (!(error instanceof ActivityFailure) || refusalOf(error) !== undefined) {
      throw error;
    }
    if (error.cause instanceof TimeoutFailure) {
      throw new Blocked(`The ${name} stage did not finish in time.`);
    }
    if (error.cause instanceof ApplicationFailure) {
      throw new Blocked(stageFailureWords(name, error.cause.message, failedAttempts(error, retry)));
    }
    throw error;
  }
}

/** The nearest stage before `index` that builds; with none, the ticket has nowhere to go back to. */
function buildStageBefore(stages: readonly PlannedStage[], index: number): number {
  const build = stages.slice(0, index).findLastIndex((stage) => stage.role === 'build');
  if (build === -1) {
    const name = stages[index]?.name ?? '';
    throw new Blocked(`The stage "${name}" sent the ticket back, but no stage before it builds.`);
  }
  return build;
}

/**
 * Waits for a person's decision on `commit` at the stage, until its deadline. Decisions are kept
 * until a stage takes them, so one sent just before the stage began still counts.
 */
async function decisionOn(
  stage: PlannedHumanStage,
  commit: CommitId,
  decisions: StageDecision[],
): Promise<StageDecision> {
  const isFor = (decision: StageDecision) =>
    decision.stage === stage.name && decision.commit === commit;
  await condition(() => decisions.some(isFor), stage.timeoutMs);
  const index = decisions.findIndex(isFor);
  const [decision] = index === -1 ? [] : decisions.splice(index, 1);
  if (decision === undefined) {
    throw new Blocked(`Nobody decided on the stage "${stage.name}" before its deadline.`);
  }
  return decision;
}

/**
 * Waits for a person's decision on the review, until the stage's deadline. Decisions on other
 * reviews never count, so a late or repeated one cannot pass newer work.
 */
async function reviewDecisionOn(
  stage: PlannedHumanStage,
  reviewId: ReviewId,
  decisions: ReadonlyMap<string, ReviewDecision>,
): Promise<ReviewDecision> {
  await condition(() => decisions.has(reviewId), stage.timeoutMs);
  const decision = decisions.get(reviewId);
  if (decision === undefined) {
    throw new Blocked(`Nobody decided on the stage "${stage.name}" before its deadline.`);
  }
  return decision;
}

/**
 * Merges the approved work, with the stage's attempts. Once those are used up, the ticket is blocked,
 * unless an attempt that seemed to fail had already moved `main`.
 */
async function runMerge(
  ticket: TicketRef,
  stage: PlannedMergeStage,
  from: TicketPosition,
  base: WorkBase,
  approval: Approval | undefined,
): Promise<SettledMerge | { readonly kind: 'blocked'; readonly reason: string }> {
  if (approval === undefined) {
    throw new Blocked('No person approved the ticket.');
  }
  if (approval.commit !== base.commit) {
    throw new Blocked(
      `The work changed after a person approved it, so the stage "${stage.name}" did not merge it.`,
    );
  }
  if (base.runId === null) {
    throw new Blocked(`The stage "${stage.name}" has no change to merge.`);
  }
  const request = {
    ...{ ...ticket, from, approvedBy: approval.reviewer },
    approved: { runId: base.runId, commit: approval.commit },
  };
  const { mergeTicket } = proxyActivities<PipelineActivities>({
    startToCloseTimeout: stage.timeoutMs,
    retry: retryOf(stage.retry),
  });
  try {
    return await mergeTicket(request);
  } catch (error) {
    if (!(error instanceof ActivityFailure) || refusalOf(error) !== undefined) {
      throw error;
    }
    // Git's own message can hold local paths, so people get the stage and operators the log.
    const reason =
      error.cause instanceof ApplicationFailure && error.cause.type === 'ApprovedCommitMissing'
        ? `The stage "${stage.name}" failed: the repository does not hold the approved commit.`
        : `The stage "${stage.name}" could not merge the approved work into main.`;
    const report = await giveUpMerge({ ...request, reason });
    return report.kind === 'blocked' ? { kind: 'blocked', reason } : report;
  }
}

async function runStages(
  ticket: TicketRef,
  decisions: StageDecision[],
  reviews: ReadonlyMap<string, ReviewDecision>,
): Promise<TicketPipelineResult> {
  const { stages, baseCommit } = await prepare(ticket);
  const ids = workflowIds();
  let at: TicketPosition = { status: 'Ready', runId: null };
  let base: WorkBase = { commit: baseCommit, runId: null };
  /** Where the ticket's work left `main`: what a person's diff runs from. */
  let workStart: CommitId = baseCommit;
  let returnedBy: StageJobId | null = null;
  let changesRequestedIn: ReviewId | undefined;
  let sentBack = false;
  let qaReturns = 0;
  let approval: Approval | undefined;
  let conflictedRun: RunId | undefined;

  const enter = async (role: PipelineRole): Promise<TicketPosition> => {
    at = await enterTicketStage({ ...ticket, from: at, role, sentBack });
    sentBack = false;
    return at;
  };

  let index = 0;
  for (let stage = stages[0]; stage !== undefined; stage = stages[index]) {
    switch (stage.role) {
      case 'build':
      case 'qa': {
        const { runId } = await enter(stage.role);
        if (runId === null) {
          throw ApplicationFailure.nonRetryable('A ticket in an agent stage has no run.', 'NoRun');
        }
        const report = await runStage(ticket, stage, {
          ...{ runId, base, returnedBy },
          ...(changesRequestedIn === undefined ? {} : { changesRequestedIn }),
          ...(conflictedRun === undefined ? {} : { conflictedRun }),
        });
        if (report.kind === 'returned') {
          qaReturns += 1;
          if (qaReturns >= maxQaReturns) {
            const times = String(maxQaReturns);
            throw new Blocked(
              `The stage "${stage.name}" sent the ticket back ${times} times in a row.`,
            );
          }
          returnedBy = report.jobId;
          changesRequestedIn = undefined;
          sentBack = true;
          index = buildStageBefore(stages, index);
          break;
        }
        if (stage.role === 'qa') {
          qaReturns = 0;
        }
        returnedBy = null;
        changesRequestedIn = undefined;
        conflictedRun = undefined;
        base = report.commit === null ? base : { commit: report.commit, runId };
        index += 1;
        break;
      }
      case 'human': {
        await enter('human');
        if (patched(reviewRecordsPatch)) {
          const reviewId = ReviewId.generate(ids);
          await openReview({
            ...{ ...ticket, reviewId, stage: stage.name },
            ...{ runId: base.runId, commit: base.commit, baseCommit: workStart },
          });
          const { decision, reviewerId } = await reviewDecisionOn(stage, reviewId, reviews);
          if (decision === 'changes_requested') {
            approval = undefined;
            sentBack = true;
            changesRequestedIn = reviewId;
            index = buildStageBefore(stages, index);
            break;
          }
          approval = { commit: base.commit, reviewer: parsed(UserId.parse(reviewerId)) };
          index += 1;
          break;
        }
        const { decision, reviewerId } = await decisionOn(stage, base.commit, decisions);
        if (decision === 'request_changes') {
          approval = undefined;
          sentBack = true;
          index = buildStageBefore(stages, index);
          break;
        }
        approval = { commit: base.commit, reviewer: parsed(UserId.parse(reviewerId)) };
        index += 1;
        break;
      }
      case 'merge': {
        const merge = await runMerge(ticket, stage, at, base, approval);
        // The merge moved the ticket with it: to Done, to Blocked, or back to a new build run.
        if (merge.kind === 'merged') {
          return { kind: 'done' };
        }
        if (merge.kind === 'blocked') {
          return merge;
        }
        at = merge.at;
        conflictedRun = base.runId ?? undefined;
        // `main` moved on, so the work is done again from the commit it conflicted with.
        base = { commit: merge.mainCommit, runId: null };
        workStart = merge.mainCommit;
        approval = undefined;
        index = buildStageBefore(stages, index);
        break;
      }
      default:
        return assertNever(stage);
    }
  }
  if (approval === undefined) {
    throw new Blocked('No person approved the ticket.');
  }
  await finishTicket({ ...ticket, from: at, approvedBy: approval.reviewer });
  return { kind: 'done' };
}

/**
 * Runs the ticket's stages to the end: done on a person's approval, and merged if the pipeline has
 * a merge stage, or blocked with a reason.
 */
export async function ticketPipeline(input: TicketPipelineInput): Promise<TicketPipelineResult> {
  const ticket: TicketRef = {
    orgId: parsed(OrgId.parse(input.orgId)),
    projectId: parsed(ProjectId.parse(input.projectId)),
    ticketId: parsed(TicketId.parse(input.ticketId)),
    traceId: input.traceId,
  };
  const decisions: StageDecision[] = [];
  const reviews = new Map<string, ReviewDecision>();
  // A decision by nobody is dropped here, so it can never end the workflow later.
  setHandler(decideStageSignal, (decision) => {
    if (UserId.parse(decision.reviewerId).ok) {
      decisions.push(decision);
    }
  });
  // The outbox may deliver a decision twice; the first one counts, and a review is decided once.
  setHandler(reviewDecidedSignal, (decision) => {
    if (UserId.parse(decision.reviewerId).ok && !reviews.has(decision.reviewId)) {
      reviews.set(decision.reviewId, decision);
    }
  });
  try {
    try {
      return await runStages(ticket, decisions, reviews);
    } catch (error) {
      if (!(error instanceof Blocked)) {
        throw error;
      }
      await blockTicket({ ...ticket, reason: error.reason });
      return { kind: 'blocked', reason: error.reason };
    }
  } catch (error) {
    const code = refusalOf(error);
    if (code === undefined) {
      throw error;
    }
    return { kind: 'stopped', code };
  }
}
