import type {
  AbandonedStageJob,
  OpenStageJob,
  QueuedStageJob,
  StageJob,
  StageJobAbandoned,
  StageJobQueued,
  Ticket,
  TicketDecision,
  TicketStatus,
} from '@crewboard/domain';
import type { DomainError, ProjectId, RunId, StageJobId, TicketId } from '@crewboard/kernel';
import type { ReviewStore } from '../reviews/ports.ts';
import type { StageWait } from './stage-wait.ts';

/** What a queued job carries beside its work, which only its store reads. */
export interface StageJobAttachments {
  /** For the agent: why the work came back, and why the last attempt at the build failed. */
  readonly notes: string | null;
  /** Names the attempt that waits for the job, to whoever completes it. Opaque. */
  readonly taskToken: Uint8Array;
}

/** A stage job with the token of the attempt that waits for it. */
export interface StageAttempt {
  readonly job: StageJob;
  /** Null for a job no pipeline created. */
  readonly taskToken: Uint8Array | null;
}

/**
 * What a ticket's pipeline reads and writes, inside one transaction of the organization that owns
 * the ticket. Each use case locks the ticket first, so two deliveries of one step run one after
 * the other. Every save is a conditional update that throws when nothing matches, because the row
 * is locked. A pipeline opens and closes its ticket's reviews too.
 */
export interface PipelineStore extends ReviewStore {
  /** The ticket, locked until the transaction ends; undefined if the project has none. */
  lockTicket(projectId: ProjectId, ticketId: TicketId): Promise<Ticket | undefined>;
  /** Those of the ticket's blockers that are not done. */
  unfinishedBlockerIds(ticket: Ticket): Promise<readonly TicketId[]>;
  /** Stores what a transition from `from` decided, and appends its events. */
  saveTicket(decision: TicketDecision, from: TicketStatus, traceId: string): Promise<void>;
  /** The last attempt at the stage in the run, locked; undefined before the first. */
  lockLatestJob(runId: RunId, stage: string): Promise<StageJob | undefined>;
  /** The ticket's jobs that have not ended, locked. */
  lockOpenJobs(ticketId: TicketId): Promise<readonly OpenStageJob[]>;
  /** How long the run's stage has waited for runners, over all its jobs, by `nowEpochMs`. */
  stageWait(runId: RunId, stage: string, nowEpochMs: number): Promise<StageWait>;
  /** A job as it is now; undefined if the organization has none. */
  findJob(id: StageJobId): Promise<StageJob | undefined>;
  queueJob(
    job: QueuedStageJob,
    event: StageJobQueued,
    attachments: StageJobAttachments,
    traceId: string,
  ): Promise<void>;
  saveAbandoned(job: AbandonedStageJob, event: StageJobAbandoned, traceId: string): Promise<void>;
}

/** The ticket is not where its pipeline left it: someone or something else moved it. */
export type TicketMoved = DomainError<'TicketMoved'>;
