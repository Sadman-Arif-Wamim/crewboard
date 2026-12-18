import { ProjectId, ReviewId, RunId, TicketId, UserId, type Result } from '@crewboard/kernel';
import { createManualClock } from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseCommitId, type CommitId } from '../project/repository.ts';
import {
  closeReview,
  decideReview,
  maxReviewCommentLength,
  openReview,
  parseReviewComment,
  parseReviewStage,
  type OpenReview,
  type Review,
  type ReviewComment,
} from './review.ts';

function value<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('Expected a value.');
  }
  return result.value;
}

const commit = value(parseCommitId('3b18e512dba79e4c8300dd08aeb37f8e728b8dad'));
const otherCommit = value(parseCommitId('c0ffee'.padEnd(40, '0')));
const reviewer = value(UserId.parse('01936d8a-0000-7000-8000-000000000002'));

function aClock() {
  return createManualClock({ startEpochMs: 1_800_000_000_000 });
}

function anOpenReview(): OpenReview {
  return openReview(
    {
      id: value(ReviewId.parse('01936d8a-0000-7000-8000-00000000000a')),
      projectId: value(ProjectId.parse('01936d8a-0000-7000-8000-000000000003')),
      ticketId: value(TicketId.parse('01936d8a-0000-7000-8000-000000000004')),
      stage: value(parseReviewStage('review')),
      runId: value(RunId.parse('01936d8a-0000-7000-8000-000000000007')),
      commit,
      baseCommit: otherCommit,
    },
    aClock(),
  ).review;
}

function aComment(text: string): ReviewComment {
  return value(parseReviewComment(text));
}

describe('parseReviewStage', () => {
  it('accepts a pipeline stage name and refuses anything else', () => {
    expect(parseReviewStage('review').ok).toBe(true);
    for (const name of ['', 'Review', 'code review', '9review', 'r'.repeat(33)]) {
      expect(parseReviewStage(name).ok, name).toBe(false);
    }
  });
});

describe('parseReviewComment', () => {
  it('trims a comment and makes its line endings plain line breaks', () => {
    expect(parseReviewComment('  Rename it.\r\n\tThen test it.\n')).toEqual({
      ok: true,
      value: 'Rename it.\n\tThen test it.',
    });
  });

  it('counts characters, not bytes, up to the limit', () => {
    expect(parseReviewComment('é'.repeat(maxReviewCommentLength)).ok).toBe(true);
    expect(parseReviewComment('é'.repeat(maxReviewCommentLength + 1)).ok).toBe(false);
  });

  it.each([
    ['a blank comment', ' \n '],
    ['a NUL', 'a\0b'],
    ['an escape sequence', 'a\u001b[31mb'],
    ['a C1 control', 'a\u0085b'],
  ])('refuses %s', (_name, input) => {
    expect(parseReviewComment(input)).toMatchObject({
      ok: false,
      error: { code: 'InvalidReviewComment' },
    });
  });

  it('never accepts a control character other than a line break or a tab', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', minLength: 1, maxLength: 50 }), (input) => {
        const parsed = parseReviewComment(input);
        if (parsed.ok) {
          // eslint-disable-next-line no-control-regex -- the controls are what the test looks for.
          expect(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u.test(parsed.value)).toBe(false);
        }
      }),
    );
  });
});

describe('openReview', () => {
  it('records the commit under review and the run that holds it', () => {
    const clock = aClock();
    const { review, event } = openReview({ ...anOpenReview(), runId: null }, clock);

    expect(review).toMatchObject({ status: 'open', commit, runId: null });
    expect(event).toEqual({
      type: 'ReviewOpened',
      version: 1,
      occurredAtEpochMs: clock.nowEpochMs(),
      payload: {
        projectId: review.projectId,
        ticketId: review.ticketId,
        reviewId: review.id,
        runId: null,
        commit,
      },
    });
  });
});

describe('decideReview', () => {
  it('approves the commit the person saw', () => {
    const decided = decideReview(
      anOpenReview(),
      { commit, verdict: { kind: 'approved' }, decidedBy: reviewer },
      aClock(),
    );

    expect(decided).toMatchObject({
      ok: true,
      value: {
        review: { status: 'decided', decision: { kind: 'approved', decidedBy: reviewer } },
        event: { type: 'ReviewDecided', payload: { decision: 'approved', commit } },
      },
    });
  });

  it('keeps the comment of a request for changes beside the review, never in its event', () => {
    const comment = aComment('Rename the function.');
    const decided = value(
      decideReview(
        anOpenReview(),
        { commit, verdict: { kind: 'changes_requested', comment }, decidedBy: reviewer },
        aClock(),
      ),
    );

    expect(decided.review.decision).toMatchObject({ kind: 'changes_requested', comment });
    expect(JSON.stringify(decided.event)).not.toContain('Rename');
  });

  it('refuses a decision on any other commit', () => {
    expect(
      decideReview(
        anOpenReview(),
        { commit: otherCommit, verdict: { kind: 'approved' }, decidedBy: reviewer },
        aClock(),
      ),
    ).toMatchObject({ ok: false, error: { code: 'ReviewCommitMismatch' } });
  });

  it('refuses a second decision, and a decision on a closed review', () => {
    const clock = aClock();
    const approve = (review: Review) =>
      decideReview(review, { commit, verdict: { kind: 'approved' }, decidedBy: reviewer }, clock);
    const decided = value(approve(anOpenReview())).review;
    const closed = closeReview(anOpenReview(), clock).review;

    expect(approve(decided)).toMatchObject({ ok: false, error: { code: 'ReviewClosed' } });
    expect(approve(closed)).toMatchObject({ ok: false, error: { code: 'ReviewClosed' } });
  });

  it('accepts a decision only on an open review of the same commit', () => {
    const commits: readonly CommitId[] = [commit, otherCommit];
    fc.assert(
      fc.property(
        fc.constantFrom('open', 'decided', 'closed'),
        fc.constantFrom(...commits),
        (status, decidedOn) => {
          const clock = aClock();
          const open = anOpenReview();
          const review: Review =
            status === 'open'
              ? open
              : status === 'closed'
                ? closeReview(open, clock).review
                : value(
                    decideReview(
                      open,
                      { commit, verdict: { kind: 'approved' }, decidedBy: reviewer },
                      clock,
                    ),
                  ).review;
          const decided = decideReview(
            review,
            { commit: decidedOn, verdict: { kind: 'approved' }, decidedBy: reviewer },
            clock,
          );
          expect(decided.ok).toBe(status === 'open' && decidedOn === commit);
        },
      ),
    );
  });
});

describe('closeReview', () => {
  it('ends a review without a decision, and records it', () => {
    const { review, event } = closeReview(anOpenReview(), aClock());

    expect(review.status).toBe('closed');
    expect(event).toMatchObject({ type: 'ReviewClosed', payload: { reviewId: review.id } });
  });
});
