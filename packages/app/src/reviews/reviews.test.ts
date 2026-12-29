import {
  createTicket,
  markReady,
  parseCommitId,
  parseReviewComment,
  startWork,
  submitForReview,
  TicketStatus,
  type CommitId,
  type Ticket,
} from '@crewboard/domain';
import {
  OrgId,
  ProjectId,
  ReviewId,
  RunId,
  TicketId,
  UserId,
  type Result,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { blockTicket } from '../pipelines/move-ticket.ts';
import { startStageAttempt } from '../pipelines/stage-attempts.ts';
import { createInMemoryPipelines } from '../pipelines/test-support.ts';
import { createRecordingTracer } from '../testing.ts';
import { exampleTicketKey } from '../tickets/test-support.ts';
import { decideTicketReview, openTicketReview, reviewNotes } from './reviews.ts';

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const commit: CommitId = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));
const baseCommit: CommitId = parsed(parseCommitId('ba5e'.padEnd(40, '0')));
const newerCommit: CommitId = parsed(parseCommitId('7e57'.padEnd(40, '0')));

/** A ticket in review, as its pipeline leaves it after a build, and its review's steps. */
function aReview() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(36));
  const tracer = createRecordingTracer();
  const pipelines = createInMemoryPipelines();
  const deps = { clock, ids, store: pipelines.store, tracer };
  const projectId = ProjectId.generate(ids);
  const draft = parsed(
    createTicket(deps, {
      projectId,
      createdBy: UserId.generate(ids),
      title: 'Add a greeting',
      description: '',
      lane: 'backend',
    }),
  ).ticket;
  const ready = parsed(markReady(deps, { ...draft, key: exampleTicketKey() })).ticket;
  const started = parsed(startWork(deps, ready, { unfinishedBlockerIds: [] })).ticket;
  const runId = 'runId' in started ? started.runId : RunId.generate(ids);
  const ticket: Ticket = parsed(submitForReview(deps, started)).ticket;
  pipelines.tickets.set(ticket.id, ticket);
  const reviewer = UserId.generate(ids);
  const open = async (reviewId: ReviewId = ReviewId.generate(ids), stage = 'review') =>
    openTicketReview(deps, {
      ...{ projectId, ticketId: ticket.id, traceId, reviewId, stage },
      ...{ runId, commit, baseCommit },
    });
  const decide = (
    reviewId: ReviewId,
    more: Partial<Parameters<typeof decideTicketReview>[1]> = {},
  ) =>
    decideTicketReview(
      { clock, store: pipelines.store, tracer },
      {
        ...{ projectId, ticketId: ticket.id, reviewId, commit },
        ...{ verdict: { kind: 'approved' }, decidedBy: reviewer, traceId },
        ...more,
      },
    );
  return { clock, ids, deps, pipelines, projectId, runId, reviewer, ticket, open, decide };
}

describe('openTicketReview', () => {
  it('opens a review of the commit the work stands at, once however often it is asked', async () => {
    const setup = aReview();
    const reviewId = ReviewId.generate(setup.ids);
    const first = parsed(await setup.open(reviewId));
    const again = parsed(await setup.open(reviewId));

    expect(first).toMatchObject({ status: 'open', commit, baseCommit, runId: setup.runId });
    expect(again).toEqual(first);
    expect(setup.pipelines.events.filter((type) => type === 'ReviewOpened')).toHaveLength(1);
  });

  it('closes the review a stage before left open, so a ticket never waits on two', async () => {
    const setup = aReview();
    const earlier = parsed(await setup.open(ReviewId.generate(setup.ids), 'design'));
    const later = parsed(await setup.open());

    expect(setup.pipelines.reviews.get(earlier.id)?.status).toBe('closed');
    expect(setup.pipelines.reviews.get(later.id)?.status).toBe('open');
  });

  it('refuses a ticket that is not in review, and a stage name the pipeline could not have', async () => {
    const setup = aReview();
    parsed(
      await blockTicket(setup.deps, {
        ...setup,
        ticketId: setup.ticket.id,
        traceId,
        reason: 'Stop.',
      }),
    );

    expect(await setup.open()).toMatchObject({ ok: false, error: { code: 'TicketMoved' } });
    expect(await aReview().open(undefined, 'Code Review')).toMatchObject({
      ok: false,
      error: { code: 'InvalidReviewStage' },
    });
  });
});

describe('decideTicketReview', () => {
  it('records an approval of the commit the person saw', async () => {
    const setup = aReview();
    const review = parsed(await setup.open());
    const decided = parsed(await setup.decide(review.id));

    expect(decided.review).toMatchObject({
      status: 'decided',
      decision: { kind: 'approved', decidedBy: setup.reviewer },
    });
    expect(decided.eventSeq).toBe(setup.pipelines.events.length);
    expect(setup.pipelines.events.at(-1)).toBe('ReviewDecided');
  });

  it('refuses a decision on another commit, and changes nothing', async () => {
    const setup = aReview();
    const review = parsed(await setup.open());

    expect(await setup.decide(review.id, { commit: newerCommit })).toMatchObject({
      ok: false,
      error: { code: 'ReviewCommitMismatch' },
    });
    expect(setup.pipelines.reviews.get(review.id)?.status).toBe('open');
  });

  it('answers the same decision again without recording it twice', async () => {
    const setup = aReview();
    const review = parsed(await setup.open());
    parsed(await setup.decide(review.id));
    const events = setup.pipelines.events.length;

    expect(parsed(await setup.decide(review.id)).eventSeq).toBe(events);
    expect(setup.pipelines.events).toHaveLength(events);
  });

  it('refuses a different decision once someone has decided', async () => {
    const setup = aReview();
    const review = parsed(await setup.open());
    parsed(await setup.decide(review.id));
    const comment = parsed(parseReviewComment('Rename it.'));

    expect(
      await setup.decide(review.id, { verdict: { kind: 'changes_requested', comment } }),
    ).toMatchObject({ ok: false, error: { code: 'ReviewClosed' } });
    expect(await setup.decide(review.id, { decidedBy: UserId.generate(setup.ids) })).toMatchObject({
      ok: false,
      error: { code: 'ReviewClosed' },
    });
  });

  it('refuses a review of another ticket, an unknown review, and an unknown ticket', async () => {
    const setup = aReview();
    const other = aReview();
    const review = parsed(await other.open());

    expect(await setup.decide(review.id)).toMatchObject({ error: { code: 'ReviewNotFound' } });
    expect(await setup.decide(ReviewId.generate(setup.ids))).toMatchObject({
      error: { code: 'ReviewNotFound' },
    });
    expect(await setup.decide(review.id, { ticketId: TicketId.generate(setup.ids) })).toMatchObject(
      { error: { code: 'TicketNotFound' } },
    );
  });

  it('refuses a decision once the ticket was blocked, which closed its review', async () => {
    const setup = aReview();
    const review = parsed(await setup.open());
    parsed(
      await blockTicket(setup.deps, {
        projectId: setup.projectId,
        ticketId: setup.ticket.id,
        traceId,
        reason: 'Nobody decided before the deadline.',
      }),
    );

    expect(setup.pipelines.tickets.get(setup.ticket.id)?.status).toBe(TicketStatus.Blocked);
    expect(await setup.decide(review.id)).toMatchObject({ error: { code: 'ReviewClosed' } });
  });
});

describe('a request for changes', () => {
  it('becomes the notes of the next build, and never anything else does', async () => {
    const setup = aReview();
    const review = parsed(await setup.open());
    const comment = parsed(parseReviewComment('Greet in French too.'));
    const decided = parsed(
      await setup.decide(review.id, { verdict: { kind: 'changes_requested', comment } }),
    );

    expect(reviewNotes(decided.review)).toBe(
      'A person reviewed the work and asked for changes:\n\nGreet in French too.',
    );
    expect(reviewNotes(review)).toBeNull();

    const runId = RunId.generate(setup.ids);
    setup.pipelines.tickets.set(setup.ticket.id, {
      ...setup.ticket,
      status: TicketStatus.InProgress,
      runId,
      startedAtEpochMs: setup.clock.nowEpochMs(),
    });
    const started = parsed(
      await startStageAttempt(setup.deps, {
        ...{ projectId: setup.projectId, ticketId: setup.ticket.id, traceId },
        ...{ orgId: OrgId.generate(setup.ids), runId, stage: 'build', role: 'build' },
        ...{ base: { commit, runId: setup.runId }, taskToken: new Uint8Array([7]) },
        returnedBy: { kind: 'review', reviewId: review.id },
      }),
    );
    expect(setup.pipelines.attachments.get(started.jobId)?.notes).toContain('Greet in French too.');
  });
});
