// Takes one ticket through its project's pipeline (ADR 0033). Deterministic, like every workflow
// (ADR 0004): git, Postgres and the runners are reached only through activities, and time only
// through timers. The ticket's status changes only in the application's use cases, which the
// activities call (architecture rule 1).
import type { PipelineRole, TicketPosition } from '@crewboard/app';
import type { CommitId } from '@crewboard/domain';
import {
  assertNever,
  OrgId,
  ProjectId,
  TicketId,
  UserId,
  type Result,
  type RunId,
  type StageJobId,
} from '@crewboard/kernel';
import {
  ActivityFailure,
  ApplicationFailure,
  condition,
  defineSignal,
  proxyActivities,
  setHandler,
  TimeoutFailure,
} from '@temporalio/workflow';
import type {
  PipelineActivities,
  SettledMerge,
  TicketRef,
} from '../activities/pipeline-activities.ts';
import type {
  PlannedAgentStage,
  PlannedHumanStage,
  PlannedMergeStage,
  PlannedStage,
  StageReport,
} from '../pipelines/planned-stages.ts';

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

/** A person's decision at a human stage, on the commit they looked at. */
export interface StageDecision {
  readonly stage: string;
  /** Counts only while this is the ticket's latest work, so it can never pass newer work. */
  readonly commit: string;
  readonly decision: 'approve' | 'request_changes';
  readonly reviewerId: string;
}

export const decideStageSignal = defineSignal<[StageDecision]>('decideStage');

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
const { enterTicketStage, finishTicket, blockTicket } = proxyActivities<PipelineActivities>({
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

/** Runs a stage's attempts; a stage that fails them all blocks the ticket. */
async function runStage(
  ticket: TicketRef,
  stage: PlannedAgentStage,
  work: {
    readonly runId: RunId;
    readonly base: WorkBase;
    readonly returnedBy: StageJobId | null;
    readonly conflictedRun?: RunId;
  },
): Promise<StageReport> {
  const { retry, timeoutMs, name, role } = stage;
  const { runAgentStage } = proxyActivities<PipelineActivities>({
    startToCloseTimeout: timeoutMs,
    retry: retryOf(retry),
  });
  try {
    return await runAgentStage({ ...ticket, ...work, stage: name, role });
  } catch (error) {
    if (!(error instanceof ActivityFailure) || refusalOf(error) !== undefined) {
      throw error;
    }
    if (error.cause instanceof TimeoutFailure) {
      throw new Blocked(`The stage "${name}" did not finish in time.`);
    }
    if (error.cause instanceof ApplicationFailure) {
      throw new Blocked(`The stage "${name}" failed: ${error.cause.message}`);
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
): Promise<TicketPipelineResult> {
  const { stages, baseCommit } = await prepare(ticket);
  let at: TicketPosition = { status: 'Ready', runId: null };
  let base: WorkBase = { commit: baseCommit, runId: null };
  let returnedBy: StageJobId | null = null;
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
          sentBack = true;
          index = buildStageBefore(stages, index);
          break;
        }
        if (stage.role === 'qa') {
          qaReturns = 0;
        }
        returnedBy = null;
        conflictedRun = undefined;
        base = report.commit === null ? base : { commit: report.commit, runId };
        index += 1;
        break;
      }
      case 'human': {
        await enter('human');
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
  // A decision by nobody is dropped here, so it can never end the workflow later.
  setHandler(decideStageSignal, (decision) => {
    if (UserId.parse(decision.reviewerId).ok) {
      decisions.push(decision);
    }
  });
  try {
    try {
      return await runStages(ticket, decisions);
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
