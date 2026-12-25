// The activities of a brief's planning (ADR 0037). Each may run more than once, and a use case
// that already did its work changes nothing.
import {
  failBriefPlanning,
  readStageWait,
  startPlannerAttempt,
  type PlannerDeps,
  type StageWait,
  type StartedPlannerAttempt,
  type Tracer,
} from '@crewboard/app';
import {
  plannerStoreIn,
  withOrgTransaction,
  type EventStore,
  type TransactionPool,
} from '@crewboard/db';
import type { BriefStatus, CommitId } from '@crewboard/domain';
import type {
  BriefId,
  Clock,
  DomainError,
  IdGenerator,
  OrgId,
  ProjectId,
  Result,
  RunId,
} from '@crewboard/kernel';
import { ApplicationFailure, CompleteAsyncError, Context } from '@temporalio/activity';
import type { PipelineRequest } from '../pipelines/read-pipeline.ts';
import type { StageWaitRequest } from './pipeline-activities.ts';

/** The brief a planning workflow runs for; every step's request names it. */
export interface BriefRef {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly briefId: BriefId;
  /** The trace ID recorded on the planning's events. */
  readonly traceId: string;
}

export interface PlannerAttemptRequest extends BriefRef {
  readonly runId: RunId;
  /** The tip of the project's main, which the planner reads. */
  readonly baseCommit: CommitId;
}

export interface FailPlanningRequest extends BriefRef {
  /** The planner's run, whose open job is abandoned; older workflows did not send it. */
  readonly runId?: RunId;
}

type Step<Request, Value> = (
  request: Request,
  signal: AbortSignal,
) => Promise<Result<Value, DomainError<string>>>;

/** The application's use cases for a brief's planning, each in a transaction of its own. */
export interface PlannerSteps {
  readonly startAttempt: Step<
    PlannerAttemptRequest & { readonly taskToken: Uint8Array },
    StartedPlannerAttempt
  >;
  readonly failPlanning: Step<FailPlanningRequest, { readonly status: BriefStatus }>;
  readonly readWait: (request: StageWaitRequest, signal: AbortSignal) => Promise<StageWait>;
}

/** The steps through Postgres, as the worker takes them. */
export function plannerStepsInPostgres(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
}): PlannerSteps {
  const { pool, eventStore, clock, ids, tracer } = deps;
  const step =
    <Input extends { readonly orgId: OrgId }, Value>(
      useCase: (deps: PlannerDeps, input: Input) => Promise<Result<Value, DomainError<string>>>,
    ): Step<Input, Value> =>
    (request, signal) =>
      withOrgTransaction(
        pool,
        request.orgId,
        (transaction) =>
          useCase({ clock, ids, tracer, store: plannerStoreIn(transaction, eventStore) }, request),
        { signal },
      );
  return {
    startAttempt: step(startPlannerAttempt),
    failPlanning: step<FailPlanningRequest, { readonly status: BriefStatus }>(failBriefPlanning),
    readWait: (request, signal) =>
      withOrgTransaction(
        pool,
        request.orgId,
        (transaction) =>
          readStageWait({ clock, tracer, store: plannerStoreIn(transaction, eventStore) }, request),
        { signal },
      ),
  };
}

/** The step's value. A refusal would be the same on every attempt, so it is not retried. */
function accepted<T>(result: Result<T, DomainError<string>>): T {
  if (!result.ok) {
    throw ApplicationFailure.nonRetryable(result.error.message, result.error.code);
  }
  return result.value;
}

/** How a planner's attempt ended, when it did not fail: the brief needs no more planning. */
export interface PlannerReport {
  readonly kind: 'planned';
}

export function createPlannerActivities(deps: {
  readonly readMain: (request: PipelineRequest, signal: AbortSignal) => Promise<CommitId>;
  readonly steps: PlannerSteps;
}) {
  const signal = () => Context.current().cancellationSignal;
  return {
    /** The commit the project's main points to, which the planner reads. */
    readMainCommit: (request: PipelineRequest): Promise<CommitId> =>
      deps.readMain(request, signal()),

    /**
     * Queues a planner's job for this attempt and leaves the attempt open: `stage-job-completer`
     * ends it when the job does. Returns at once when the brief needs no more planning, such as
     * when an earlier attempt's planner proposed just as its wait timed out.
     */
    runPlannerAttempt: async (request: PlannerAttemptRequest): Promise<PlannerReport> => {
      const context = Context.current();
      const started = accepted(
        await deps.steps.startAttempt(
          { ...request, taskToken: context.info.taskToken },
          context.cancellationSignal,
        ),
      );
      context.log.info('planner attempt started', {
        org_id: request.orgId,
        brief_id: request.briefId,
        run_id: request.runId,
        outcome: started.kind,
        ...(started.kind === 'queued' ? { job_id: started.jobId } : { status: started.status }),
      });
      if (started.kind === 'queued') {
        throw new CompleteAsyncError();
      }
      return { kind: 'planned' };
    },

    /** How long the planner's jobs have waited for runners, and what the last one waits for. */
    readPlannerWait: (request: StageWaitRequest): Promise<StageWait> =>
      deps.steps.readWait(request, signal()),

    /** Records that planning failed, unless the brief got a plan after all. */
    failPlanning: async (request: FailPlanningRequest): Promise<BriefStatus> =>
      accepted(await deps.steps.failPlanning(request, signal())).status,
  };
}

export type PlannerActivities = ReturnType<typeof createPlannerActivities>;
