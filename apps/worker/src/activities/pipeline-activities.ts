import { setTimeout as sleep } from 'node:timers/promises';
import {
  blockTicket,
  enterStage,
  finishTicket,
  giveUpMerge,
  mergeTicket,
  openTicketReview,
  readStageWait,
  startAttemptAfterConflict,
  startStageAttempt,
  type ApprovedCommit,
  type MainBranch,
  type MergeDeps,
  type MergeFailure,
  type MergeReport,
  type MoveFailure,
  type PipelineDeps,
  type PipelineRole,
  type SentBack,
  type StageWait,
  type StartedAttempt,
  type TicketPosition,
  type Tracer,
} from '@crewboard/app';
import {
  mergeStoreIn,
  pipelineStoreIn,
  withOrgTransaction,
  type EventStore,
  type TransactionPool,
} from '@crewboard/db';
import type { CommitId, Review } from '@crewboard/domain';
import type {
  Clock,
  DomainError,
  IdGenerator,
  OrgId,
  ProjectId,
  Random,
  Result,
  ReviewId,
  RunId,
  StageJobId,
  TicketId,
  UserId,
} from '@crewboard/kernel';
import { ApplicationFailure, CompleteAsyncError, Context } from '@temporalio/activity';
import { ApprovedCommitMissing } from '../repositories/merge-commit.ts';
import { stageReport, type StageReport } from '../pipelines/planned-stages.ts';
import type { PipelineRequest, PreparedPipeline } from '../pipelines/read-pipeline.ts';

/** The ticket a pipeline runs for; every step's request names it. */
export interface TicketRef {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  /** The trace ID recorded on the pipeline's events. */
  readonly traceId: string;
}

export interface EnterStageRequest extends TicketRef {
  readonly from: TicketPosition;
  readonly role: PipelineRole;
  readonly sentBack: boolean;
}

export interface AgentStageRequest extends TicketRef {
  readonly runId: RunId;
  readonly stage: string;
  readonly role: 'build' | 'qa';
  /** Where the work stands, and the run whose branch holds it; null when `main` does. */
  readonly base: { readonly commit: CommitId; readonly runId: RunId | null };
  /** The job that sent the work back, if one did. */
  readonly returnedBy: StageJobId | null;
  /**
   * The review in which a person asked for these changes, if one did. Absent from what workflows
   * scheduled before reviews were recorded (ADR 0036), so it stays optional.
   */
  readonly changesRequestedIn?: ReviewId;
  /** The run whose merge conflicted, when that is why the ticket is being built again. */
  readonly conflictedRun?: RunId;
}

export interface FinishTicketRequest extends TicketRef {
  readonly from: TicketPosition;
  readonly approvedBy: UserId;
}

export interface MergeTicketRequest extends TicketRef {
  readonly from: TicketPosition;
  /** The commit the person approved, the only one that may be merged. */
  readonly approved: ApprovedCommit;
  readonly approvedBy: UserId;
}

export interface GiveUpMergeRequest extends MergeTicketRequest {
  /** Why the ticket is blocked, unless its work turns out to be on `main`. */
  readonly reason: string;
}

/** What a merge stage came to, once no other merge is in its way. */
export type SettledMerge = Exclude<MergeReport, { readonly kind: 'busy' }>;

export interface BlockTicketRequest extends TicketRef {
  readonly reason: string;
}

/** The review a human stage opens, on the work as it stands (ADR 0036). */
export interface OpenReviewRequest extends TicketRef {
  readonly reviewId: ReviewId;
  readonly stage: string;
  /** The run whose branch holds `commit`; null when no run changed anything yet. */
  readonly runId: RunId | null;
  readonly commit: CommitId;
  /** Where the ticket's work left `main`. */
  readonly baseCommit: CommitId;
}

/** A stage of a run whose wait for runners is asked for. */
export interface StageWaitRequest {
  readonly orgId: OrgId;
  readonly runId: RunId;
  readonly stage: string;
}

type Step<Request, Value, Failure> = (
  request: Request,
  signal: AbortSignal,
) => Promise<Result<Value, Failure>>;

/** The application's use cases for a ticket's pipeline, each in a transaction of its own. */
export interface PipelineSteps {
  readonly enterStage: Step<EnterStageRequest, TicketPosition, MoveFailure>;
  readonly startStageAttempt: Step<
    AgentStageRequest & { readonly taskToken: Uint8Array },
    StartedAttempt,
    DomainError<string>
  >;
  readonly finishTicket: Step<FinishTicketRequest, TicketPosition, MoveFailure>;
  readonly mergeTicket: Step<MergeTicketRequest, MergeReport, MergeFailure>;
  readonly giveUpMerge: Step<
    GiveUpMergeRequest,
    MergeReport | { readonly kind: 'blocked' },
    DomainError<string>
  >;
  readonly blockTicket: Step<BlockTicketRequest, TicketPosition, DomainError<string>>;
  readonly openReview: Step<OpenReviewRequest, Review, DomainError<string>>;
  readonly readWait: (request: StageWaitRequest, signal: AbortSignal) => Promise<StageWait>;
}

/** What sent the work back to this attempt: a check's job, or a person's review. */
function sentBackOf(request: AgentStageRequest): SentBack | null {
  if (request.returnedBy !== null) {
    return { kind: 'job', jobId: request.returnedBy };
  }
  return request.changesRequestedIn === undefined
    ? null
    : { kind: 'review', reviewId: request.changesRequestedIn };
}

/** Queues a job with what sent the work back to it: a job's findings, or a merge's conflict. */
export function startAttempt(
  deps: PipelineDeps & Pick<MergeDeps, 'merges'>,
  { conflictedRun, ...request }: AgentStageRequest & { readonly taskToken: Uint8Array },
) {
  return conflictedRun === undefined
    ? startStageAttempt(deps, { ...request, returnedBy: sentBackOf(request) })
    : startAttemptAfterConflict(deps, { ...request, conflictedRun });
}

/** The steps through Postgres, as the worker takes them. */
export function pipelineStepsInPostgres(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
  /** Every project's `main`, which only the merge stage moves. */
  readonly main: MainBranch;
}): PipelineSteps {
  const { pool, eventStore, clock, ids, tracer, main } = deps;
  const step =
    <Input, Value, Failure>(
      useCase: (
        deps: PipelineDeps & MergeDeps,
        input: Input,
        signal: AbortSignal,
      ) => Promise<Result<Value, Failure>>,
    ): Step<Input & Pick<TicketRef, 'orgId'>, Value, Failure> =>
    (request, signal) =>
      withOrgTransaction(
        pool,
        request.orgId,
        (transaction) =>
          useCase(
            {
              ...{ clock, ids, tracer, main },
              store: pipelineStoreIn(transaction, eventStore),
              merges: mergeStoreIn(transaction, eventStore),
            },
            request,
            signal,
          ),
        { signal },
      );
  return {
    enterStage: step(enterStage),
    startStageAttempt: step(startAttempt),
    finishTicket: step(finishTicket),
    mergeTicket: step(mergeTicket),
    giveUpMerge: step(giveUpMerge),
    blockTicket: step(blockTicket),
    openReview: step(openTicketReview),
    readWait: (request, signal) =>
      withOrgTransaction(
        pool,
        request.orgId,
        (transaction) =>
          readStageWait(
            { clock, tracer, store: pipelineStoreIn(transaction, eventStore) },
            request,
          ),
        { signal },
      ),
  };
}

export interface PipelineActivityDeps {
  /** `readPipeline` with its git and folders. */
  readonly readPipeline: (
    request: PipelineRequest,
    signal: AbortSignal,
  ) => Promise<PreparedPipeline>;
  readonly steps: PipelineSteps;
  /** Spreads the waits of merges into one repository. */
  readonly random: Random;
}

/** The longest wait before asking again for a repository another merge holds. */
const maxBusyWaitMs = 1_000;

/**
 * Repeats `attempt` while another merge holds the repository. Each try is a transaction of its own,
 * so a waiting merge holds no database connection. It stops with the activity's own time, which
 * Temporal does not signal to an activity that sends no heartbeats.
 */
async function onceFree<T extends { readonly kind: string }>(
  random: Random,
  attempt: (signal: AbortSignal) => Promise<Result<T, DomainError<string>>>,
): Promise<Exclude<T, { readonly kind: 'busy' }>> {
  const { cancellationSignal, info } = Context.current();
  const signal = AbortSignal.any([
    cancellationSignal,
    AbortSignal.timeout(info.startToCloseTimeoutMs),
  ]);
  for (;;) {
    const report = accepted(await attempt(signal));
    if (isFree(report)) {
      return report;
    }
    // Between a quarter of the longest wait and all of it.
    const share = 0.25 + (0.75 * random.nextUint32()) / 2 ** 32;
    await sleep(share * maxBusyWaitMs, undefined, { signal });
  }
}

function isFree<T extends { readonly kind: string }>(
  report: T,
): report is Exclude<T, { readonly kind: 'busy' }> {
  return report.kind !== 'busy';
}

/** The step's value. A refusal would be the same on every attempt, so it is not retried. */
function accepted<T>(result: Result<T, DomainError<string>>): T {
  if (!result.ok) {
    throw ApplicationFailure.nonRetryable(result.error.message, result.error.code);
  }
  return result.value;
}

/**
 * The activities of the ticket pipeline (ADR 0033). Each may run more than once, and a use case that
 * already did its work changes nothing. Anything thrown but a refusal, such as Postgres being away,
 * is retried.
 */
export function createPipelineActivities({ readPipeline, steps, random }: PipelineActivityDeps) {
  const signal = () => Context.current().cancellationSignal;
  const logMerge = (
    { orgId, ticketId, approved }: MergeTicketRequest,
    report: SettledMerge | { readonly kind: 'blocked' },
  ) => {
    Context.current().log.info('merge settled', {
      org_id: orgId,
      ticket_id: ticketId,
      run_id: approved.runId,
      approved_commit: approved.commit,
      outcome: report.kind,
      ...(report.kind === 'merged' ? { merge_commit: report.mergeCommit } : {}),
    });
  };
  return {
    /** The stages the ticket goes through, and the commit its work starts from. */
    preparePipeline: (request: PipelineRequest): Promise<PreparedPipeline> =>
      readPipeline(request, signal()),

    /** Moves the ticket to its next stage; answers where it is now. */
    enterTicketStage: async (request: EnterStageRequest): Promise<TicketPosition> =>
      accepted(await steps.enterStage(request, signal())),

    /**
     * Queues a job for this attempt and leaves the attempt open: the outbox consumer
     * `stage-job-completer` ends it when the job does (ADR 0032), and no worker slot is held until
     * then. Returns only when an earlier attempt's job had already decided the stage.
     */
    runAgentStage: async (request: AgentStageRequest): Promise<StageReport> => {
      const context = Context.current();
      const started = accepted(
        await steps.startStageAttempt(
          { ...request, taskToken: context.info.taskToken },
          context.cancellationSignal,
        ),
      );
      context.log.info('stage attempt started', {
        org_id: request.orgId,
        ticket_id: request.ticketId,
        run_id: request.runId,
        stage: request.stage,
        job_id: started.jobId,
        outcome: started.kind,
      });
      if (started.kind === 'queued') {
        throw new CompleteAsyncError();
      }
      return stageReport(started.jobId, started.verdict);
    },

    /** How long the stage's jobs have waited for runners, and what the last one waits for. */
    readStageWait: (request: StageWaitRequest): Promise<StageWait> =>
      steps.readWait(request, signal()),

    /** Marks the ticket done, on a person's approval. */
    finishTicket: async (request: FinishTicketRequest): Promise<TicketPosition> =>
      accepted(await steps.finishTicket(request, signal())),

    /**
     * Merges the approved commit into `main` and finishes the ticket, or sends it back to build on
     * a conflict (ADR 0035). Merges into one repository wait here for each other.
     */
    mergeTicket: async (request: MergeTicketRequest): Promise<SettledMerge> => {
      try {
        const report = await onceFree(random, (stop) => steps.mergeTicket(request, stop));
        logMerge(request, report);
        return report;
      } catch (error) {
        if (error instanceof ApprovedCommitMissing) {
          throw ApplicationFailure.nonRetryable(error.message, error.name);
        }
        throw error;
      }
    },

    /** Blocks a ticket whose merge failed, unless its work reached `main` after all. */
    giveUpMerge: async (
      request: GiveUpMergeRequest,
    ): Promise<SettledMerge | { readonly kind: 'blocked' }> => {
      const report = await onceFree(random, (stop) => steps.giveUpMerge(request, stop));
      logMerge(request, report);
      return report;
    },

    /**
     * Opens a review of the ticket's work for a person's decision (ADR 0036). The workflow chose its
     * ID, so a retry opens the same one.
     */
    openReview: async (request: OpenReviewRequest): Promise<void> => {
      accepted(await steps.openReview(request, signal()));
    },

    /** Stops the ticket, with the reason shown to people. */
    blockTicket: async (request: BlockTicketRequest): Promise<TicketPosition> =>
      accepted(await steps.blockTicket(request, signal())),
  };
}

export type PipelineActivities = ReturnType<typeof createPipelineActivities>;
