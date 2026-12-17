import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { maxReviewSummaryBytes, parseReviewSummary, requestReview } from './review-request.ts';
import { aLeasedJob } from './test-support.ts';

/** A clock and IDs for the example job, the same on every run. */
function exampleDeps() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_250 });
  return { clock, ids: createSeededIdGenerator(clock, createSeededRandom(17)) };
}

describe('parseReviewSummary', () => {
  it('trims a summary and accepts one of exactly the most bytes', () => {
    expect(parseReviewSummary(' Added a greeting.\n')).toEqual({
      ok: true,
      value: 'Added a greeting.',
    });
    expect(parseReviewSummary('s'.repeat(maxReviewSummaryBytes)).ok).toBe(true);
  });

  it('refuses a summary that is blank, too long or holds a NUL', () => {
    for (const input of [' \n', 's'.repeat(maxReviewSummaryBytes + 1), 'a\0b']) {
      expect(parseReviewSummary(input)).toEqual({
        ok: false,
        error: {
          code: 'InvalidReviewSummary',
          message: 'A review’s summary must be 1 to 8192 bytes of text, without NUL characters.',
        },
      });
    }
  });
});

describe('requestReview', () => {
  const summaryOf = (text: string) => {
    const summary = parseReviewSummary(text);
    if (!summary.ok) {
      throw new Error('Expected a valid summary.');
    }
    return summary.value;
  };

  it('answers the request and its event, which leaves the summary out', () => {
    const { job, clock, runIds } = aLeasedJob(exampleDeps());
    const summary = summaryOf('Added a greeting.');
    expect(requestReview(job, { summary, alreadyRequested: false }, clock)).toEqual({
      ok: true,
      value: {
        request: { summary, requestedAtEpochMs: clock.nowEpochMs() },
        event: {
          type: 'ReviewRequested',
          version: 1,
          occurredAtEpochMs: clock.nowEpochMs(),
          payload: runIds,
        },
      },
    });
  });

  it('refuses a second request of the same lease', () => {
    const { job, clock } = aLeasedJob(exampleDeps());
    const again = { summary: summaryOf('Again.'), alreadyRequested: true };
    expect(requestReview(job, again, clock)).toEqual({
      ok: false,
      error: {
        code: 'ReviewAlreadyRequested',
        message: 'This run has already requested a review.',
      },
    });
  });
});
