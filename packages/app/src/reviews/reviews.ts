// A person's review of a ticket's work (architecture rule 10, ADR 0036). The pipeline opens a review
// on the commit its work stands at; a signed-in person decides on that commit; the decision's event
// reaches the pipeline through the outbox, which moves the ticket. Nothing here talks to Temporal.
import {
  decideReview,
  openReview,
  parseReviewStage,
  TicketStatus,
  type CommitId,
  type InvalidReviewStage,
  type Review,
  type ReviewClosed,
  type ReviewCommitMismatch,
  type ReviewVerdict,
  type TicketKey,
} from '@crewboard/domain';
import {
  err,
  ok,
  type CancellationSignal,
  type Clock,
  type OrgId,
  type ProjectId,
  type Result,
  type ReviewId,
  type RunId,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import { ticketNotFound, type TicketNotFound } from '../tickets/ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { PipelineDeps, PipelineTicket } from '../pipelines/move-ticket.ts';
import { ticketMoved } from '../pipelines/move-ticket.ts';
import type { TicketMoved } from '../pipelines/ports.ts';
import { closeOpenReview } from './close-review.ts';
import {
  reviewNotFound,
  type RecordedDecision,
  type ReviewNotFound,
  type ReviewReader,
  type ReviewSnapshot,
  type ReviewStore,
  type TicketNotInReview,
} from './ports.ts';

/** What a pipeline opens a review on. */
export interface ReviewOpeningInput extends PipelineTicket {
  /** Chosen by the pipeline, so that opening the same review twice opens it once. */
  readonly reviewId: ReviewId;
  readonly stage: string;
  readonly runId: RunId | null;
  readonly commit: CommitId;
  readonly baseCommit: CommitId;
}

/**
 * Opens a review of the ticket's work at a human stage, once the ticket is in review. Safe to
 * repeat: a review that exists is answered again. A review another stage left open is closed first,
 * so a ticket never waits on two.
 */
export function openTicketReview(
  deps: PipelineDeps,
  input: ReviewOpeningInput,
): Promise<Result<Review, TicketNotFound | TicketMoved | InvalidReviewStage>> {
  return inUseCaseSpan(deps.tracer, 'openTicketReview', async () => {
    const stage = parseReviewStage(input.stage);
    if (!stage.ok) {
      return stage;
    }
    const { projectId, ticketId, traceId } = input;
    const ticket = await deps.store.lockTicket(projectId, ticketId);
    if (ticket === undefined) {
      return err(ticketNotFound);
    }
    const existing = await deps.store.lockReview(input.reviewId);
    if (existing !== undefined) {
      return existing.ticketId === ticketId ? ok(existing) : err(ticketMoved(ticket));
    }
    if (ticket.status !== TicketStatus.InReview) {
      return err(ticketMoved(ticket));
    }
    await closeOpenReview(deps, ticketId, traceId);
    const { review, event } = openReview(
      {
        ...{ id: input.reviewId, projectId, ticketId, stage: stage.value },
        ...{ runId: input.runId, commit: input.commit, baseCommit: input.baseCommit },
      },
      deps.clock,
    );
    await deps.store.insertReview(review, event, traceId);
    return ok(review);
  });
}

/** What a person asked a ticket's next build to change; null for any other review. */
export function reviewNotes(review: Review): string | null {
  if (review.status !== 'decided' || review.decision.kind !== 'changes_requested') {
    return null;
  }
  return `A person reviewed the work and asked for changes:\n\n${review.decision.comment}`;
}

export interface DecideReviewDeps {
  readonly clock: Clock;
  /** Inside the write route's transaction, which also stores its idempotency record. */
  readonly store: ReviewStore;
  readonly tracer: Tracer;
}

export interface DecideReviewInput {
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly reviewId: ReviewId;
  /** The commit the person looked at. */
  readonly commit: CommitId;
  readonly verdict: ReviewVerdict;
  readonly decidedBy: UserId;
  readonly traceId: string;
}

export type DecideReviewFailure =
  TicketNotFound | ReviewNotFound | TicketNotInReview | ReviewClosed | ReviewCommitMismatch;

/** The decided review, and where its event, or the latest one, is in the log. */
export interface DecidedReviewResult extends RecordedDecision {
  readonly review: Review;
  readonly ticketKey: TicketKey;
}

/**
 * Records a signed-in person's decision on the commit they looked at. The same decision again on
 * the same commit, such as from a second tab, changes nothing and answers the latest `seq`
 * (ADR 0024); any other decision on a review that is no longer open is refused.
 */
export function decideTicketReview(
  deps: DecideReviewDeps,
  input: DecideReviewInput,
): Promise<Result<DecidedReviewResult, DecideReviewFailure>> {
  return inUseCaseSpan(deps.tracer, 'decideTicketReview', async () => {
    const ticket = await deps.store.lockTicket(input.projectId, input.ticketId);
    if (ticket === undefined) {
      return err(ticketNotFound);
    }
    const review = await deps.store.lockReview(input.reviewId);
    if (review?.ticketId !== ticket.id) {
      return err(reviewNotFound);
    }
    if (
      review.status === 'decided' &&
      review.commit === input.commit &&
      review.decision.kind === input.verdict.kind &&
      review.decision.decidedBy === input.decidedBy
    ) {
      const eventSeq = await deps.store.latestEventSeq();
      return ok({ review, ticketKey: ticket.key, eventSeq });
    }
    if (review.status === 'open' && ticket.status !== TicketStatus.InReview) {
      return err({
        code: 'TicketNotInReview',
        message: `The ticket is ${ticket.status}, not waiting for a review.`,
      });
    }
    const decided = decideReview(
      review,
      { commit: input.commit, verdict: input.verdict, decidedBy: input.decidedBy },
      deps.clock,
    );
    if (!decided.ok) {
      return decided;
    }
    const recorded = await deps.store.saveDecision(
      decided.value.review,
      decided.value.event,
      input.traceId,
    );
    return ok({
      review: decided.value.review,
      ticketKey: ticket.key,
      eventSeq: recorded.eventSeq,
    });
  });
}

/** A ticket's latest review, with the runs that made and checked its work. */
export function readTicketReview(
  deps: { readonly reader: ReviewReader; readonly tracer: Tracer },
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
  },
  signal: CancellationSignal,
): Promise<Result<ReviewSnapshot, ProjectNotFound | TicketNotFound | ReviewNotFound>> {
  return inUseCaseSpan(deps.tracer, 'readTicketReview', () =>
    deps.reader.latest(input.orgId, input.projectId, input.ticketId, signal),
  );
}

/** One review of a ticket, such as the one whose diff a person opens. */
export function findTicketReview(
  deps: { readonly reader: ReviewReader; readonly tracer: Tracer },
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly reviewId: ReviewId;
  },
  signal: CancellationSignal,
): Promise<Result<Review, ProjectNotFound | TicketNotFound | ReviewNotFound>> {
  return inUseCaseSpan(deps.tracer, 'findTicketReview', () =>
    deps.reader.find(input.orgId, input.projectId, input.ticketId, input.reviewId, signal),
  );
}
