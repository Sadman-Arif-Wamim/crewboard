// Reviews over real Postgres, as crewboard_app: opened by a pipeline, decided by a person, closed
// when the ticket is blocked, and read for the review screen.
import {
  blockTicket,
  decideTicketReview,
  openTicketReview,
  type DecideReviewInput,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import {
  eventCatalogue,
  parseCommitId,
  parseReviewComment,
  type CommitId,
} from '@crewboard/domain';
import {
  ReviewId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
  type OrgId,
  type ProjectId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { pipelineStoreIn } from '../pipelines/pipeline-store.ts';
import { aPopulatedOrganization } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { withOrgTransaction } from '../transaction.ts';
import { createReviewReader } from './review-reader.ts';
import { reviewStoreIn } from './review-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(37));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const tracer = createRecordingTracer();
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = () => AbortSignal.timeout(20_000);

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const commitOf = (digits: string): CommitId => parsed(parseCommitId(digits.padEnd(40, '0')));
const baseCommit = commitOf('ba5e');
const workCommit = commitOf('c0ffee');

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

interface Place {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly userId: UserId;
}

/** A ticket in review, the build job that made `workCommit` and the QA job that checked it. */
async function aTicketInReview(place: Place) {
  const { orgId, projectId } = place;
  const ticketId = TicketId.generate(ids);
  await postgres.owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at, status,
       status_since)
     VALUES ($1, $2, $3, 'Add a greeting', '', 'backend', now(), 'InReview', now())`,
    [ticketId, orgId, projectId],
  );
  const runner = await postgres.owner.query<{ id: string }>(
    'SELECT id FROM runners WHERE org_id = $1',
    [orgId],
  );
  const runnerId = parsed(RunnerId.parse(runner.rows[0]?.id ?? ''));
  const addJob = async (stage: string, runId: RunId, from: CommitId, change: CommitId | null) => {
    const jobId = StageJobId.generate(ids);
    const test = { status: 'passed', duration_ms: 90, output_tail: `ok - ${stage}\n` };
    const result = {
      outcome: 'succeeded',
      change:
        change === null
          ? null
          : { commit: change, diff: { files_changed: 1, insertions: 2, deletions: 0 } },
      test,
    };
    await postgres.owner.query(
      `INSERT INTO stage_jobs (
         id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status,
         fencing_token, outcome, completed_by, completed_at, result
       )
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, now(), 'completed', 1, 'succeeded', $8, now(), $9)`,
      [jobId, orgId, projectId, ticketId, runId, stage, from, runnerId, JSON.stringify(result)],
    );
    await postgres.owner.query(
      `INSERT INTO stage_job_review_requests (org_id, job_id, fencing_token, summary, requested_at)
       VALUES ($1, $2, 1, $3, now())`,
      [orgId, jobId, `The ${stage} agent's summary.`],
    );
    return jobId;
  };
  const buildRun = RunId.generate(ids);
  const buildJob = await addJob('build', buildRun, baseCommit, workCommit);
  const qaJob = await addJob('qa', RunId.generate(ids), workCommit, null);
  return { ticketId, buildRun, buildJob, qaJob };
}

function inPipeline<T>(
  orgId: OrgId,
  work: (deps: Parameters<typeof openTicketReview>[0]) => Promise<T>,
): Promise<T> {
  return withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) => work({ clock, ids, tracer, store: pipelineStoreIn(transaction, eventStore) }),
    { signal: signal() },
  );
}

function decide(orgId: OrgId, input: DecideReviewInput) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) =>
      decideTicketReview({ clock, tracer, store: reviewStoreIn(transaction, eventStore) }, input),
    { signal: signal() },
  );
}

async function storedEvents(orgId: OrgId, type: string) {
  const found = await postgres.owner.query<{ payload: unknown; actor: unknown }>(
    'SELECT payload, actor FROM events WHERE org_id = $1 AND type = $2 ORDER BY seq',
    [orgId, type],
  );
  return found.rows;
}

describe('ticket reviews', () => {
  it('opens a review once, takes one decision on its commit, and keeps the comment out of events', async () => {
    const place = await aPopulatedOrganization(postgres.owner, ids);
    const { orgId, projectId, userId } = place;
    const { ticketId, buildRun } = await aTicketInReview(place);
    const reviewId = ReviewId.generate(ids);
    const opening = {
      ...{ projectId, ticketId, traceId, reviewId, stage: 'review' },
      ...{ runId: buildRun, commit: workCommit, baseCommit },
    };
    parsed(await inPipeline(orgId, (deps) => openTicketReview(deps, opening)));
    parsed(await inPipeline(orgId, (deps) => openTicketReview(deps, opening)));
    expect(await storedEvents(orgId, 'ticket.review_opened')).toHaveLength(1);

    const comment = parsed(parseReviewComment('Greet in French too.'));
    const input: DecideReviewInput = {
      ...{ projectId, ticketId, reviewId, commit: workCommit, decidedBy: userId, traceId },
      verdict: { kind: 'changes_requested', comment },
    };
    expect(await decide(orgId, { ...input, commit: commitOf('07e4') })).toMatchObject({
      ok: false,
      error: { code: 'ReviewCommitMismatch' },
    });
    const decided = parsed(await decide(orgId, input));
    expect(decided.review).toMatchObject({ status: 'decided', decision: { comment } });
    expect(await decide(orgId, { ...input, verdict: { kind: 'approved' } })).toMatchObject({
      ok: false,
      error: { code: 'ReviewClosed' },
    });

    const [event] = await storedEvents(orgId, 'ticket.review_decided');
    expect(event).toMatchObject({
      payload: { review_id: reviewId, decision: 'changes_requested', decided_by: userId },
      actor: { kind: 'user', user_id: userId },
    });
    expect(JSON.stringify(event)).not.toContain('French');
    const outbox = await postgres.owner.query(
      `SELECT 1 FROM outbox AS o JOIN events AS e ON e.org_id = o.org_id AND e.id = o.event_id
       WHERE e.org_id = $1 AND e.type = 'ticket.review_decided'`,
      [orgId],
    );
    expect(outbox.rows).toHaveLength(1);
  });

  it('closes the open review of a ticket that is blocked', async () => {
    const place = await aPopulatedOrganization(postgres.owner, ids);
    const { orgId, projectId, userId } = place;
    const { ticketId, buildRun } = await aTicketInReview(place);
    const reviewId = ReviewId.generate(ids);
    parsed(
      await inPipeline(orgId, (deps) =>
        openTicketReview(deps, {
          ...{ projectId, ticketId, traceId, reviewId, stage: 'review' },
          ...{ runId: buildRun, commit: workCommit, baseCommit },
        }),
      ),
    );
    parsed(
      await inPipeline(orgId, (deps) =>
        blockTicket(deps, { projectId, ticketId, traceId, reason: 'Nobody decided in time.' }),
      ),
    );

    expect(await storedEvents(orgId, 'ticket.review_closed')).toHaveLength(1);
    expect(
      await decide(orgId, {
        ...{ projectId, ticketId, reviewId, commit: workCommit, decidedBy: userId, traceId },
        verdict: { kind: 'approved' },
      }),
    ).toMatchObject({ ok: false, error: { code: 'ReviewClosed' } });
  });

  it('refuses a second open review of one ticket in the database itself', async () => {
    const place = await aPopulatedOrganization(postgres.owner, ids);
    const { ticketId } = await aTicketInReview(place);
    const insert = () =>
      postgres.owner.query(
        `INSERT INTO ticket_reviews (
           org_id, id, project_id, ticket_id, stage, work_commit, base_commit, opened_at, status
         )
         VALUES ($1, $2, $3, $4, 'review', $5, $5, now(), 'open')`,
        [place.orgId, ReviewId.generate(ids), place.projectId, ticketId, workCommit],
      );
    await insert();

    await expect(insert()).rejects.toMatchObject({ constraint: 'ticket_reviews_one_open' });
  });

  it('reads the latest review with the run that made its commit and the runs that checked it', async () => {
    const place = await aPopulatedOrganization(postgres.owner, ids);
    const { orgId, projectId } = place;
    const { ticketId, buildRun, buildJob, qaJob } = await aTicketInReview(place);
    const reader = createReviewReader({ pool: postgres.app, eventStore });
    expect(await reader.latest(orgId, projectId, ticketId, signal())).toMatchObject({
      ok: false,
      error: { code: 'ReviewNotFound' },
    });
    const reviewId = ReviewId.generate(ids);
    parsed(
      await inPipeline(orgId, (deps) =>
        openTicketReview(deps, {
          ...{ projectId, ticketId, traceId, reviewId, stage: 'review' },
          ...{ runId: buildRun, commit: workCommit, baseCommit },
        }),
      ),
    );

    const snapshot = parsed(await reader.latest(orgId, projectId, ticketId, signal()));
    expect(snapshot.review).toMatchObject({ id: reviewId, status: 'open', baseCommit });
    expect(snapshot.ticketKey).toMatch(/^EXAMPLE-\d+$/);
    expect(snapshot.author).toMatchObject({
      jobId: buildJob,
      stage: 'build',
      test: { status: 'passed', outputTail: 'ok - build\n' },
      summary: "The build agent's summary.",
    });
    expect(snapshot.checks).toEqual([
      expect.objectContaining({ jobId: qaJob, summary: "The qa agent's summary." }),
    ]);
    expect(parsed(await reader.find(orgId, projectId, ticketId, reviewId, signal())).id).toBe(
      reviewId,
    );
    expect(
      await reader.find(orgId, projectId, TicketId.generate(ids), reviewId, signal()),
    ).toMatchObject({ ok: false, error: { code: 'TicketNotFound' } });
  });
});
