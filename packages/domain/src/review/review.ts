// A person's review of a ticket's work at a human stage of its pipeline (architecture rule 10).
// The pipeline opens a review on the exact commit the work stands at, and a person decides on that
// commit only: a decision for any other commit, or on a review that is no longer open, is refused,
// so nobody can approve work they did not see.
import {
  err,
  ok,
  type Brand,
  type Clock,
  type DomainError,
  type ProjectId,
  type Result,
  type ReviewId,
  type RunId,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import type { CommitId } from '../project/repository.ts';

/** The longest comment a person may send with a request for changes, in characters. */
export const maxReviewCommentLength = 4_000;

/** What a person asks to change: plain text, which the next build's agent receives as notes. */
export type ReviewComment = Brand<string, 'ReviewComment'>;

/** A human stage's name, by the pipeline file's rule, repeated here: domain cannot import it. */
export type ReviewStage = Brand<string, 'ReviewStage'>;

export type InvalidReviewComment = DomainError<'InvalidReviewComment'>;
export type InvalidReviewStage = DomainError<'InvalidReviewStage'>;

/** The review was decided already, or closed because the ticket moved on. */
export type ReviewClosed = DomainError<'ReviewClosed'>;

/** The decision names another commit than the one under review: the person saw other work. */
export type ReviewCommitMismatch = DomainError<'ReviewCommitMismatch'>;

/** What a person may decide, as stored names. */
export const reviewDecisionKinds = ['approved', 'changes_requested'] as const;
export type ReviewDecisionKind = (typeof reviewDecisionKinds)[number];

/** What a person decides, before it is recorded. */
export type ReviewVerdict =
  | { readonly kind: 'approved' }
  | { readonly kind: 'changes_requested'; readonly comment: ReviewComment };

/** A recorded decision: who made it and when. */
export type ReviewDecision = ReviewVerdict & {
  readonly decidedBy: UserId;
  readonly decidedAtEpochMs: number;
};

interface ReviewBase {
  readonly id: ReviewId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly stage: ReviewStage;
  /** The run whose branch holds `commit`; null when no run changed anything yet. */
  readonly runId: RunId | null;
  /** The work under review. Only a decision on exactly this commit counts. */
  readonly commit: CommitId;
  /** Where the ticket's work left `main`: the diff a person reviews runs from here to `commit`. */
  readonly baseCommit: CommitId;
  readonly openedAtEpochMs: number;
}

export interface OpenReview extends ReviewBase {
  readonly status: 'open';
}

export interface DecidedReview extends ReviewBase {
  readonly status: 'decided';
  readonly decision: ReviewDecision;
}

/** The ticket left review without a decision, such as when its deadline passed. */
export interface ClosedReview extends ReviewBase {
  readonly status: 'closed';
  readonly closedAtEpochMs: number;
}

export type Review = OpenReview | DecidedReview | ClosedReview;

interface ReviewEventOf<Type extends string, Payload> {
  readonly type: Type;
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: {
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly reviewId: ReviewId;
  } & Payload;
}

/** Recorded when a pipeline waits for a person. IDs and the commit only. */
export type ReviewOpened = ReviewEventOf<
  'ReviewOpened',
  { readonly runId: RunId | null; readonly commit: CommitId }
>;

/** Recorded when a person decides. The comment is their words, so it stays beside the review. */
export type ReviewDecided = ReviewEventOf<
  'ReviewDecided',
  {
    readonly commit: CommitId;
    readonly decision: ReviewDecisionKind;
    readonly decidedBy: UserId;
  }
>;

/** Recorded when a review ends without a decision. */
export interface ReviewClosedEvent {
  readonly type: 'ReviewClosed';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: {
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly reviewId: ReviewId;
  };
}

const stagePattern = /^[a-z][a-z0-9-]{0,31}$/;

export function parseReviewStage(input: string): Result<ReviewStage, InvalidReviewStage> {
  if (!stagePattern.test(input)) {
    return err({
      code: 'InvalidReviewStage',
      message: 'A stage’s name is 1 to 32 lowercase letters, digits and hyphens.',
    });
  }
  // Safe: the pattern is the definition of a stage's name.
  return ok(input as ReviewStage);
}

/** Whether a character may stand in a comment: printable text, a line break or a tab. */
function isAllowed(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  if (character === '\n' || character === '\t') {
    return true;
  }
  return code >= 0x20 && !(code >= 0x7f && code <= 0x9f);
}

/**
 * Parses a comment: line endings made `\n`, trimmed, 1 to 4,000 characters, with no control
 * characters other than line breaks and tabs.
 */
export function parseReviewComment(input: string): Result<ReviewComment, InvalidReviewComment> {
  const comment = input.replaceAll('\r\n', '\n').trim();
  const characters = Array.from(comment);
  if (
    characters.length === 0 ||
    characters.length > maxReviewCommentLength ||
    !characters.every(isAllowed)
  ) {
    return err({
      code: 'InvalidReviewComment',
      message: `Say what to change in 1 to ${String(maxReviewCommentLength)} characters of text.`,
    });
  }
  // Safe: the checks above are the definition of a valid comment.
  return ok(comment as ReviewComment);
}

/** What a pipeline needs to open a review. */
export type ReviewOpening = Omit<ReviewBase, 'openedAtEpochMs'>;

/** Opens a review of the ticket's work as it stands. */
export function openReview(
  opening: ReviewOpening,
  clock: Clock,
): { readonly review: OpenReview; readonly event: ReviewOpened } {
  const now = clock.nowEpochMs();
  const { id, projectId, ticketId, runId, commit } = opening;
  return {
    review: { ...opening, status: 'open', openedAtEpochMs: now },
    event: {
      type: 'ReviewOpened',
      version: 1,
      occurredAtEpochMs: now,
      payload: { projectId, ticketId, reviewId: id, runId, commit },
    },
  };
}

function reviewClosed(review: Review): ReviewClosed {
  return {
    code: 'ReviewClosed',
    message:
      review.status === 'decided'
        ? 'Someone already decided on this review.'
        : 'This review closed without a decision; the ticket has moved on.',
  };
}

/**
 * Records a person's decision on the commit they looked at. Refused when the review is not open,
 * or when `commit` is not the one under review.
 */
export function decideReview(
  review: Review,
  input: {
    readonly commit: CommitId;
    readonly verdict: ReviewVerdict;
    readonly decidedBy: UserId;
  },
  clock: Clock,
): Result<
  { readonly review: DecidedReview; readonly event: ReviewDecided },
  ReviewClosed | ReviewCommitMismatch
> {
  if (review.status !== 'open') {
    return err(reviewClosed(review));
  }
  if (input.commit !== review.commit) {
    return err({
      code: 'ReviewCommitMismatch',
      message: `The work under review is commit ${review.commit}, not ${input.commit}. Look at it again before deciding.`,
    });
  }
  const now = clock.nowEpochMs();
  const decision: ReviewDecision = {
    ...input.verdict,
    decidedBy: input.decidedBy,
    decidedAtEpochMs: now,
  };
  const { id, projectId, ticketId, commit } = review;
  return ok({
    review: { ...review, status: 'decided', decision },
    event: {
      type: 'ReviewDecided',
      version: 1,
      occurredAtEpochMs: now,
      payload: {
        ...{ projectId, ticketId, reviewId: id, commit },
        decision: input.verdict.kind,
        decidedBy: input.decidedBy,
      },
    },
  });
}

/** Ends an open review without a decision, because its ticket left review. */
export function closeReview(
  review: OpenReview,
  clock: Clock,
): { readonly review: ClosedReview; readonly event: ReviewClosedEvent } {
  const now = clock.nowEpochMs();
  return {
    review: { ...review, status: 'closed', closedAtEpochMs: now },
    event: {
      type: 'ReviewClosed',
      version: 1,
      occurredAtEpochMs: now,
      payload: { projectId: review.projectId, ticketId: review.ticketId, reviewId: review.id },
    },
  };
}
