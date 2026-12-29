// The review routes over in-memory storage and a scripted differ: what a person sees, the commit
// carried end to end, and who may decide. The routes over Postgres are in reviews.int.test.ts.
import { openTicketReview, reviewNotFound, type ReviewReader } from '@crewboard/app';
import {
  createInMemoryIdentityStore,
  createInMemoryPipelines,
  createRecordingTracer,
  type InMemoryIdentityStore,
  type InMemoryPipelines,
  exampleTicketKey,
} from '@crewboard/app/testing';
import {
  createTicket,
  markReady,
  parseCommitId,
  parseOrganizationName,
  startSession,
  startWork,
  submitForReview,
  type CommitId,
} from '@crewboard/domain';
import {
  err,
  ok,
  OrgId,
  PasskeyId,
  ProjectId,
  ReviewId,
  UserId,
  type Result,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { currentTraceId } from '../http/trace-id.ts';
import type { RunDiff } from '../repositories/run-diffs.ts';
import { buildServer } from '../server.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(37));
const origin = 'http://localhost:5173';
const traceId = '0af7651916cd43dd8448eb211c80319c';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const commit: CommitId = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));
const baseCommit: CommitId = parsed(parseCommitId('ba5e'.padEnd(40, '0')));
const otherCommit: CommitId = parsed(parseCommitId('0dd'.padEnd(40, '0')));

let server: FastifyInstance;
let identities: InMemoryIdentityStore;
let pipelines: InMemoryPipelines;
let diffs: RunDiff[];
/** Where the routes get the current trace ID; a test may use the server's own. */
let traceIdOf: () => string;
/** The trace ID each saved decision was given, in order. */
let decisionTraces: string[];

/** Reads the in-memory reviews as the Postgres reader does: a ticket's newest, or one by ID. */
function readerOf(board: InMemoryPipelines): ReviewReader {
  const ofTicket = (ticketId: string) =>
    [...board.reviews.values()].filter((review) => review.ticketId === ticketId);
  return {
    latest: (_orgId, _projectId, ticketId) => {
      const review = ofTicket(ticketId).at(-1);
      return Promise.resolve(
        review === undefined
          ? err(reviewNotFound)
          : ok({
              ...{ review, ticketKey: exampleTicketKey(), author: null, checks: [] },
              eventSeq: board.events.length,
            }),
      );
    },
    find: (_orgId, _projectId, ticketId, reviewId) => {
      const review = ofTicket(ticketId).find((candidate) => candidate.id === reviewId);
      return Promise.resolve(review === undefined ? err(reviewNotFound) : ok(review));
    },
  };
}

beforeEach(async () => {
  identities = createInMemoryIdentityStore();
  pipelines = createInMemoryPipelines();
  diffs = [];
  traceIdOf = () => traceId;
  decisionTraces = [];
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        clock,
        ids,
        identityStore: identities,
        idempotentWrites: inMemoryIdempotentWrites(),
        traceId: () => traceIdOf(),
        tracer: createRecordingTracer(),
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: {
        ...unavailableTicketDeps(),
        reviewStoreIn: () => ({
          ...pipelines.store,
          saveDecision: (review, event, decisionTrace) => {
            decisionTraces.push(decisionTrace);
            return pipelines.store.saveDecision(review, event, decisionTrace);
          },
        }),
        reviewReader: readerOf(pipelines),
        differ: {
          diff: () => Promise.resolve(diffs.shift() ?? { kind: 'diff', files: [] }),
        },
      },
    },
  );
});

afterEach(async () => {
  await server.close();
});

/** A member signed in to a new organization, and a ticket of theirs whose review is open. */
async function anOpenReview() {
  const orgId = OrgId.generate(ids);
  const userId = UserId.generate(ids);
  const started = startSession(
    { clock, ids, random: createSeededRandom(1) },
    { userId, passkeyId: PasskeyId.generate(ids) },
  );
  identities.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    session: started.session,
    revokedAtEpochMs: null,
  });
  identities.addMembership(orgId, parsed(parseOrganizationName('Example Org')), userId, 'member');
  const deps = { clock, ids };
  const projectId = ProjectId.generate(ids);
  const draft = parsed(
    createTicket(deps, {
      ...{ projectId, createdBy: userId, title: 'Add a greeting', description: '' },
      lane: 'backend',
    }),
  ).ticket;
  const ready = parsed(markReady(deps, { ...draft, key: exampleTicketKey() })).ticket;
  const inProgress = parsed(startWork(deps, ready, { unfinishedBlockerIds: [] })).ticket;
  const ticket = parsed(submitForReview(deps, inProgress)).ticket;
  pipelines.tickets.set(ticket.id, ticket);
  const review = parsed(
    await openTicketReview(
      { clock, ids, store: pipelines.store, tracer: createRecordingTracer() },
      {
        ...{ projectId, ticketId: ticket.id, traceId, reviewId: ReviewId.generate(ids) },
        ...{ stage: 'review', runId: null, commit, baseCommit },
      },
    ),
  );
  const path = `/v1/orgs/${orgId}/projects/${projectId}/tickets/${ticket.id}`;
  const cookie = `${sessionCookieName}=${Buffer.from(started.token).toString('base64url')}`;
  return { orgId, userId, review, path, cookie };
}

let keys = 0;

function decide(
  setup: { readonly path: string; readonly cookie?: string },
  reviewId: string,
  action: 'approve' | 'request-changes',
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  keys += 1;
  return server.inject({
    method: 'POST',
    url: `${setup.path}/reviews/${reviewId}/${action}`,
    headers: {
      origin,
      'idempotency-key': `"example-key-${String(keys)}"`,
      ...(setup.cookie === undefined ? {} : { cookie: setup.cookie }),
      ...headers,
    },
    payload,
  });
}

describe('GET …/tickets/{ticket_id}/review', () => {
  it('shows the open review, naming the commit to decide on', async () => {
    const setup = await anOpenReview();
    const response = await server.inject({
      url: `${setup.path}/review`,
      headers: { cookie: setup.cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      review: {
        ...{ id: setup.review.id, status: 'open', commit, base_commit: baseCommit },
        ...{ decision: null, closed_at: null },
      },
      author: null,
      checks: [],
    });
    expect(response.headers['crewboard-event-seq']).toBe(String(pipelines.events.length));
  });

  it('refuses anyone who is not signed in', async () => {
    const setup = await anOpenReview();
    const response = await server.inject({ url: `${setup.path}/review` });
    expect(response.statusCode).toBe(401);
  });
});

describe('GET …/reviews/{review_id}/diff', () => {
  it('sends the diff as JSON text, naming its commit, whatever the work holds', async () => {
    const setup = await anOpenReview();
    const patch = 'diff --git a/x b/x\n+<script>alert(1)</script>\u202E\n';
    diffs.push({
      kind: 'diff',
      files: [{ path: '<b>x</b>', previousPath: null, added: 1, removed: 0, patch }],
    });
    const response = await server.inject({
      url: `${setup.path}/reviews/${setup.review.id}/diff`,
      headers: { cookie: setup.cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.json()).toEqual({
      ...{ review_id: setup.review.id, commit, base_commit: baseCommit, complete: true },
      files: [{ path: '<b>x</b>', previous_path: null, added: 1, removed: 0, patch }],
    });
  });

  it('lists a change too large to show without its patches', async () => {
    const setup = await anOpenReview();
    diffs.push({
      kind: 'too-large',
      files: [{ path: 'big.txt', previousPath: null, added: 90_000, removed: 0 }],
    });
    const response = await server.inject({
      url: `${setup.path}/reviews/${setup.review.id}/diff`,
      headers: { cookie: setup.cookie },
    });

    expect(response.json()).toMatchObject({
      complete: false,
      files: [{ path: 'big.txt', added: 90_000, patch: null }],
    });
  });

  it.each([
    ['busy', 503, 'ReviewDiffBusy'],
    ['timed-out', 503, 'ReviewDiffTimedOut'],
    ['commit-unavailable', 409, 'ReviewDiffUnavailable'],
  ] as const)('answers a %s diff with %i %s', async (kind, status, code) => {
    const setup = await anOpenReview();
    diffs.push({ kind });
    const response = await server.inject({
      url: `${setup.path}/reviews/${setup.review.id}/diff`,
      headers: { cookie: setup.cookie },
    });

    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ code });
    expect(response.headers['retry-after']).toBe(status === 503 ? '5' : undefined);
  });
});

describe('POST …/reviews/{review_id}/approve and request-changes', () => {
  it('records an approval of exactly the commit the diff named, once', async () => {
    const setup = await anOpenReview();
    const first = await decide(
      setup,
      setup.review.id,
      'approve',
      { commit },
      {
        'idempotency-key': '"example-approval"',
      },
    );
    const replayed = await decide(
      setup,
      setup.review.id,
      'approve',
      { commit },
      {
        'idempotency-key': '"example-approval"',
      },
    );

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      review: {
        ...{ status: 'decided', commit },
        decision: { kind: 'approved', comment: null, decided_by: setup.userId },
      },
    });
    expect(first.headers['crewboard-event-seq']).toBe(String(pipelines.events.length));
    // Compared as JSON: the stored answer is jsonb, which does not keep the key order.
    expect(replayed.json()).toEqual(first.json());
    expect(replayed.statusCode).toBe(first.statusCode);
    expect(pipelines.events.filter((type) => type === 'ReviewDecided')).toHaveLength(1);
  });

  it('saves a decision with no active span, under a new valid trace ID', async () => {
    traceIdOf = currentTraceId;
    const setup = await anOpenReview();
    const response = await decide(setup, setup.review.id, 'approve', { commit });

    expect(response.statusCode).toBe(200);
    // What the event store requires: 32 lowercase hex digits, not all zero.
    expect(decisionTraces).toEqual([expect.stringMatching(/^(?!0{32})[0-9a-f]{32}$/)]);
  });

  it('refuses a decision on any other commit, and changes nothing', async () => {
    const setup = await anOpenReview();
    const response = await decide(setup, setup.review.id, 'approve', { commit: otherCommit });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'ReviewCommitMismatch' });
    expect(pipelines.reviews.get(setup.review.id)?.status).toBe('open');
  });

  it('refuses a second, different decision on a decided review', async () => {
    const setup = await anOpenReview();
    await decide(setup, setup.review.id, 'approve', { commit });
    const response = await decide(setup, setup.review.id, 'request-changes', {
      commit,
      comment: 'Too late.',
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'ReviewClosed' });
  });

  it('asks for changes with a comment, which only the review keeps', async () => {
    const setup = await anOpenReview();
    const response = await decide(setup, setup.review.id, 'request-changes', {
      commit,
      comment: '  Greet in French too.\r\n',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      review: { decision: { kind: 'changes_requested', comment: 'Greet in French too.' } },
    });
  });

  it('refuses an empty comment with 422, and a commit that is not one with 400', async () => {
    const setup = await anOpenReview();
    const empty = await decide(setup, setup.review.id, 'request-changes', {
      commit,
      comment: ' ',
    });
    const malformed = await decide(setup, setup.review.id, 'approve', { commit: 'main' });

    expect(empty.statusCode).toBe(422);
    expect(empty.json()).toMatchObject({ code: 'InvalidReviewComment' });
    expect(malformed.statusCode).toBe(400);
  });

  it('refuses a decision before the pipeline opened a review', async () => {
    const setup = await anOpenReview();
    const response = await decide(setup, ReviewId.generate(ids), 'approve', { commit });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'ReviewNotFound' });
  });

  it('refuses a runner’s credential or an agent’s token: only a person decides', async () => {
    const setup = await anOpenReview();
    for (const token of ['example-runner-credential', 'example.agent.token']) {
      const response = await decide(
        { path: setup.path },
        setup.review.id,
        'approve',
        { commit },
        {
          authorization: `Bearer ${token}`,
        },
      );
      expect(response.statusCode).toBe(401);
    }
    expect(pipelines.reviews.get(setup.review.id)?.status).toBe('open');
  });
});
