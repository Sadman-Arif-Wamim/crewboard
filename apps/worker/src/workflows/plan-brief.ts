// Plans one brief (ADR 0037): a planner run, a stage job like any other, reads the project's main
// and proposes a plan through the board's tools. Up to three attempts, each with its own job and
// the limits of its role, and seven days in all to wait for runners (ADR 0050); when all end without
// a plan, or no runner comes, the brief's planning has failed. Deterministic, like every workflow (ADR 0004): Postgres, git and the runners
// are reached only through activities.
import { attemptTimeoutMs } from '@crewboard/domain';
import {
  BriefId,
  createIdGenerator,
  OrgId,
  ProjectId,
  RunId,
  type IdGenerator,
  type Result,
} from '@crewboard/kernel';
import {
  ActivityFailure,
  ApplicationFailure,
  patched,
  proxyActivities,
  uuid4,
  workflowInfo,
} from '@temporalio/workflow';
import type {
  BriefRef,
  PlannerActivities,
  PlannerAttemptRequest,
} from '../activities/planner-activities.ts';
import { separateWaitPatch, withinWait } from './stage-wait.ts';

/** What starts a brief's planning: plain JSON, parsed here. */
export interface PlanBriefInput {
  readonly orgId: string;
  readonly projectId: string;
  readonly briefId: string;
  /** Recorded on every event the planning causes. */
  readonly traceId: string;
  /**
   * How long the planner may wait for runners, over all its attempts (ADR 0050). Absent from
   * workflows started before it, whose attempts have an hour each, the wait included.
   */
  readonly waitMs?: number;
}

export type PlanBriefResult =
  /** A planner proposed a plan, or the brief needed none. */
  | { readonly kind: 'planned' }
  | { readonly kind: 'failed'; readonly status: string }
  /** The brief is gone or another refusal came; `code` is the refusal's. */
  | { readonly kind: 'stopped'; readonly code: string };

/** How many planner runs a brief gets before its planning has failed. */
export const plannerAttempts = 3;

const boardRetry = {
  initialInterval: '1 second',
  backoffCoefficient: 2,
  maximumInterval: '1 minute',
} as const;

const { readMainCommit } = proxyActivities<PlannerActivities>({
  scheduleToCloseTimeout: '1 hour',
  startToCloseTimeout: '2 minutes',
  retry: boardRetry,
});
const { failPlanning, readPlannerWait } = proxyActivities<PlannerActivities>({
  startToCloseTimeout: '30 seconds',
  retry: boardRetry,
});
// Each attempt queues a job of its own; a refusal, or a run that failed for good, is not retried.
const attemptRetry = {
  maximumAttempts: plannerAttempts,
  initialInterval: '10 seconds',
  backoffCoefficient: 2,
  maximumInterval: '5 minutes',
} as const;

/** Runs the planner's attempts until one plans; false if no runner took them in time. */
async function runPlanner(
  request: PlannerAttemptRequest,
  waitMs: number | undefined,
): Promise<boolean> {
  const { runPlannerAttempt } = proxyActivities<PlannerActivities>({
    startToCloseTimeout: waitMs === undefined ? '60 minutes' : attemptTimeoutMs(waitMs),
    retry: attemptRetry,
  });
  if (waitMs === undefined) {
    await runPlannerAttempt(request);
    return true;
  }
  const { orgId, runId } = request;
  const ended = await withinWait(
    waitMs,
    () => readPlannerWait({ orgId, runId, stage: 'plan' }),
    () => runPlannerAttempt(request),
  );
  return ended.kind === 'ended';
}

function parsed<T>(result: Result<T, { readonly code: string; readonly message: string }>): T {
  if (!result.ok) {
    throw ApplicationFailure.nonRetryable(result.error.message, result.error.code);
  }
  return result.value;
}

/** The code a use case refused with; undefined for a failed or timed-out run. */
function refusalOf(error: ActivityFailure): string | undefined {
  const { cause } = error;
  return cause instanceof ApplicationFailure && cause.type === 'BriefNotFound'
    ? cause.type
    : undefined;
}

/** IDs the workflow makes itself, from its start time and Temporal's replayable `uuid4`. */
function workflowIds(): IdGenerator {
  const startedAtEpochMs = workflowInfo().startTime.getTime();
  return createIdGenerator(
    { nowEpochMs: () => startedAtEpochMs },
    { nextUint32: () => Number.parseInt(uuid4().replaceAll('-', '').slice(0, 8), 16) },
  );
}

export async function planBrief(input: PlanBriefInput): Promise<PlanBriefResult> {
  const brief: BriefRef = {
    orgId: parsed(OrgId.parse(input.orgId)),
    projectId: parsed(ProjectId.parse(input.projectId)),
    briefId: parsed(BriefId.parse(input.briefId)),
    traceId: input.traceId,
  };
  const runId = RunId.generate(workflowIds());
  try {
    const baseCommit = await readMainCommit({ orgId: brief.orgId, projectId: brief.projectId });
    const waitMs =
      input.waitMs !== undefined && patched(separateWaitPatch) ? input.waitMs : undefined;
    if (await runPlanner({ ...brief, runId, baseCommit }, waitMs)) {
      return { kind: 'planned' };
    }
    return { kind: 'failed', status: await failPlanning({ ...brief, runId }) };
  } catch (error) {
    if (!(error instanceof ActivityFailure)) {
      throw error;
    }
    const refusal = refusalOf(error);
    if (refusal !== undefined) {
      return { kind: 'stopped', code: refusal };
    }
    // Every attempt failed or ran out of time, or the repository could not be read.
    return { kind: 'failed', status: await failPlanning({ ...brief, runId }) };
  }
}
