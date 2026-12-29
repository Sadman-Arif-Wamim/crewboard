import type {
  ClosedReview,
  DecidedReview,
  OpenReview,
  Review,
  ReviewClosedEvent,
  ReviewDecided,
  ReviewOpened,
  TestRun,
  Ticket,
  TicketKey,
} from '@crewboard/domain';
import type {
  CancellationSignal,
  DomainError,
  OrgId,
  ProjectId,
  Result,
  ReviewId,
  RunId,
  StageJobId,
  TicketId,
} from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import type { TicketNotFound } from '../tickets/ports.ts';

/** The ticket has no review with this ID, or no review at all. */
export type ReviewNotFound = DomainError<'ReviewNotFound'>;

export const reviewNotFound: ReviewNotFound = {
  code: 'ReviewNotFound',
  message: 'The ticket has no such review.',
};

/** A person decided on a ticket that is not waiting for one. */
export type TicketNotInReview = DomainError<'TicketNotInReview'>;

/** Where a decision's event landed in the organization's log: its consistency token. */
export interface RecordedDecision {
  readonly eventSeq: number;
}

/**
 * Reviews, inside one transaction of the organization that owns them. The ticket is locked before
 * its reviews, in every use case, so a decision and a pipeline's step on one ticket run one after
 * the other. Every save is a conditional update that throws when nothing matches.
 */
export interface ReviewStore {
  /** The ticket, locked until the transaction ends; undefined if the project has none. */
  lockTicket(projectId: ProjectId, ticketId: TicketId): Promise<Ticket | undefined>;
  /** A review, locked; undefined if the organization has none with this ID. */
  lockReview(id: ReviewId): Promise<Review | undefined>;
  /** The ticket's open review, locked; undefined when it has none. It never has two. */
  lockOpenReview(ticketId: TicketId): Promise<OpenReview | undefined>;
  insertReview(review: OpenReview, event: ReviewOpened, traceId: string): Promise<void>;
  /** Stores the decision of a review that was open, and appends its event. */
  saveDecision(
    review: DecidedReview,
    event: ReviewDecided,
    traceId: string,
  ): Promise<RecordedDecision>;
  /** Stores the end of a review that was open, and appends its event. */
  saveClosedReview(review: ClosedReview, event: ReviewClosedEvent, traceId: string): Promise<void>;
  /** The `seq` of the organization's latest event, the token of a decision that changed nothing. */
  latestEventSeq(): Promise<number>;
}

/** A run whose work a person looks at: what it tested, and what its agent said of it. */
export interface ReviewedRun {
  readonly jobId: StageJobId;
  readonly runId: RunId;
  readonly stage: string;
  readonly test: TestRun | null;
  /** The agent's words for the reviewer: untrusted text. Null when it asked for no review. */
  readonly summary: string | null;
}

/** A ticket's latest review, with what a person needs to decide, read in one snapshot. */
export interface ReviewSnapshot {
  readonly review: Review;
  readonly ticketKey: TicketKey;
  /** The run that made the commit under review; null when no run changed anything. */
  readonly author: ReviewedRun | null;
  /** Runs that checked the commit under review, such as QA, oldest first. */
  readonly checks: readonly ReviewedRun[];
  readonly eventSeq: number;
}

/** Reads reviews, each call in its own read-only snapshot (ADR 0024). */
export interface ReviewReader {
  latest(
    orgId: OrgId,
    projectId: ProjectId,
    ticketId: TicketId,
    signal: CancellationSignal,
  ): Promise<Result<ReviewSnapshot, ProjectNotFound | TicketNotFound | ReviewNotFound>>;
  find(
    orgId: OrgId,
    projectId: ProjectId,
    ticketId: TicketId,
    reviewId: ReviewId,
    signal: CancellationSignal,
  ): Promise<Result<Review, ProjectNotFound | TicketNotFound | ReviewNotFound>>;
}
