// An agent's word that its work is ready to be looked at. It moves no ticket and passes no gate:
// the pipeline decides what happens next.
import { err, ok, type Brand, type Clock, type DomainError, type Result } from '@crewboard/kernel';
import type { AgentEventPayload } from '../capability/decision.ts';
import { agentEventPayload } from './agent-event.ts';
import type { LeasedStageJob } from './stage-job.ts';
import { utf8Bytes } from './utf8.ts';

export const maxReviewSummaryBytes = 8 * 1024;

/** What the agent says it did, for whoever reviews it. */
export type ReviewSummary = Brand<string, 'ReviewSummary'>;

export type InvalidReviewSummary = DomainError<'InvalidReviewSummary'>;

/** The run asked for a review before, under the same lease. */
export type ReviewAlreadyRequested = DomainError<'ReviewAlreadyRequested'>;

export interface ReviewRequest {
  readonly summary: ReviewSummary;
  readonly requestedAtEpochMs: number;
}

/** Recorded when an agent asks for a review. The summary is its words, so it stays out. */
export interface ReviewRequested {
  readonly type: 'ReviewRequested';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: AgentEventPayload;
}

/** Parses a summary: trimmed, 1 to 8,192 bytes, without NUL characters. */
export function parseReviewSummary(input: string): Result<ReviewSummary, InvalidReviewSummary> {
  const summary = input.trim();
  const bytes = utf8Bytes(summary);
  if (bytes === 0 || bytes > maxReviewSummaryBytes || summary.includes('\0')) {
    return err({
      code: 'InvalidReviewSummary',
      message: `A review’s summary must be 1 to ${String(maxReviewSummaryBytes)} bytes of text, without NUL characters.`,
    });
  }
  // Safe: the checks above are the definition of a valid summary.
  return ok(summary as ReviewSummary);
}

/** The one review the run may ask for under its lease, and the event that records it. */
export function requestReview(
  job: LeasedStageJob,
  input: { readonly summary: ReviewSummary; readonly alreadyRequested: boolean },
  clock: Clock,
): Result<
  { readonly request: ReviewRequest; readonly event: ReviewRequested },
  ReviewAlreadyRequested
> {
  if (input.alreadyRequested) {
    return err({
      code: 'ReviewAlreadyRequested',
      message: 'This run has already requested a review.',
    });
  }
  const requestedAtEpochMs = clock.nowEpochMs();
  return ok({
    request: { summary: input.summary, requestedAtEpochMs },
    event: {
      type: 'ReviewRequested',
      version: 1,
      occurredAtEpochMs: requestedAtEpochMs,
      payload: agentEventPayload(job),
    },
  });
}
