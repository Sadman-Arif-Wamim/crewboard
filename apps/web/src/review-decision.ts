// A person's decision on a review, as its buttons show it (ADR 0036). The board never claims a
// decision before the server records it: a click turns the buttons pending at once, and only the
// server's answer turns them into "Approved" or "Changes requested".
import type { Refusal, Review, ReviewChoice } from './api.ts';

/** The most a comment may hold, as the server counts it: code points, after trimming. */
export const maxCommentLength = 4_000;

/**
 * One decision as sent, with its Idempotency-Key. Sending the same choice again after a failure
 * reuses the key, so a retry after a lost answer is answered as the first request was and never
 * decides twice; any other choice is a new attempt with a new key.
 */
export interface SentDecision {
  readonly choice: ReviewChoice;
  readonly key: string;
}

function sameChoice(a: ReviewChoice, b: ReviewChoice): boolean {
  return (
    a.kind === b.kind &&
    a.commit === b.commit &&
    (a.kind === 'approve' || (b.kind === 'request-changes' && a.comment === b.comment))
  );
}

/** The decision to send for `choice`: the last one again if it is the same choice. */
export function decisionToSend(
  last: SentDecision | undefined,
  choice: ReviewChoice,
  newKey: () => string,
): SentDecision {
  return last !== undefined && sameChoice(last.choice, choice) ? last : { choice, key: newKey() };
}

/** Why a comment cannot be sent, in words; undefined when it can. */
export function checkComment(comment: string): string | undefined {
  const trimmed = comment.trim();
  if (trimmed === '') {
    return 'Say what to change.';
  }
  // Code points, as the server counts them, so an emoji counts once.
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- code points are the point.
  if ([...trimmed].length > maxCommentLength) {
    return `Keep it to ${String(maxCommentLength)} characters.`;
  }
  return undefined;
}

/** What the confirmed decision is, in the words its button turns into. */
export function confirmedWords(review: Review): string | undefined {
  if (review.status !== 'decided' || review.decision === null) {
    return undefined;
  }
  return review.decision.kind === 'approved' ? 'Approved' : 'Changes requested';
}

/** Why the server refused a decision, in words a person can act on. */
export function refusalMessage(refusal: Refusal): string {
  switch (refusal.code) {
    case 'ReviewCommitMismatch':
      return 'The work changed since this diff was read. Look at the new diff before deciding.';
    case 'ReviewClosed':
      return 'This review is no longer open: it closed, or someone else decided first.';
    case 'TicketNotInReview':
      return 'The ticket is no longer waiting for review.';
    case 'ReviewNotFound':
      return 'This review no longer exists. Close the ticket and open it again.';
    case 'InvalidReviewComment':
      return refusal.detail ?? 'The comment can’t be sent as it is.';
    case undefined:
    default:
      return 'The decision wasn’t recorded. Try again.';
  }
}
