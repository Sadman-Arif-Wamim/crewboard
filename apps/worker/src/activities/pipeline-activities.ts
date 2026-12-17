import {
  blockTicket,
  enterStage,
  finishTicket,
  startStageAttempt,
  type MoveFailure,
  type PipelineDeps,
  type PipelineRole,
  type StartedAttempt,
  type TicketPosition,
  type Tracer,
} from '@crewboard/app';
import {
  pipelineStoreIn,
  withOrgTransaction,
  type EventStore,
  type TransactionPool,
} from '@crewboard/db';
import type { CommitId } from '@crewboard/domain';
import type {
  Clock,
  DomainError,
  IdGenerator,
  OrgId,
  ProjectId,
  Result,
  RunId,
  StageJobId,
  TicketId,
  UserId,
} from '@crewboard/kernel';
import { ApplicationFailure, CompleteAsyncError, Context } from '@temporalio/activity';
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
}

export interface FinishTicketRequest extends TicketRef {
  readonly from: TicketPosition;
  readonly approvedBy: UserId;
}

export interface BlockTicketRequest extends TicketRef {
  readonly reason: string;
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
  readonly blockTicket: Step<BlockTicketRequest, TicketPosition, DomainError<string>>;
}

/** The steps through Postgres, as the worker takes them. */
export function pipelineStepsInPostgres(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
}): PipelineSteps {
  const { pool, eventStore, clock, ids, tracer } = deps;
  const step =
    <Input, Value, Failure>(
      useCase: (deps: PipelineDeps, input: Input) => Promise<Result<Value, Failure>>,
    ): Step<Input & Pick<TicketRef, 'orgId'>, Value, Failure> =>
    (request, signal) =>
      withOrgTransaction(
        pool,
        request.orgId,
        (transaction) =>
          useCase({ clock, ids, tracer, store: pipelineStoreIn(transaction, eventStore) }, request),
        { signal },
      );
  return {
    enterStage: step(enterStage),
    startStageAttempt: step(startStageAttempt),
    finishTicket: step(finishTicket),
    blockTicket: step(blockTicket),
  };
}

export interface PipelineActivityDeps {
  /** `readPipeline` with its git and folders. */
  readonly readPipeline: (
    request: PipelineRequest,
    signal: AbortSignal,
  ) => Promise<PreparedPipeline>;
  readonly steps: PipelineSteps;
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
export function createPipelineActivities({ readPipeline, steps }: PipelineActivityDeps) {
  const signal = () => Context.current().cancellationSignal;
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

    /** Marks the ticket done, on a person's approval. */
    finishTicket: async (request: FinishTicketRequest): Promise<TicketPosition> =>
      accepted(await steps.finishTicket(request, signal())),

    /** Stops the ticket, with the reason shown to people. */
    blockTicket: async (request: BlockTicketRequest): Promise<TicketPosition> =>
      accepted(await steps.blockTicket(request, signal())),
  };
}

export type PipelineActivities = ReturnType<typeof createPipelineActivities>;
