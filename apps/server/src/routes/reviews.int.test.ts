// The review gate against the migrated Compose stack, like tickets.int.test.ts: a person signs up
// for real, the ticket reaches review through the pipeline's own use cases, and the decision, its
// event and its idempotency record commit together under row-level security.
import { enterStage, openTicketReview } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import {
  blockerStoreIn,
  draftStoreIn,
  labelStoreIn,
  createEventStore,
  createIdempotentWrites,
  createIdentityStore,
  createPool,
  createProjectReader,
  createReviewReader,
  createTicketHistoryReader,
  createTicketReader,
  pipelineStoreIn,
  projectStoreIn,
  reviewStoreIn,
  ticketStoreIn,
  withOrgTransaction,
  type DatabasePool,
} from '@crewboard/db';
import { eventCatalogue, markReady, parseCommitId, type CommitId } from '@crewboard/domain';
import { OrgId, ProjectId, ReviewId, TicketId, type Result } from '@crewboard/kernel';
import { systemClock, systemIdGenerator } from '@crewboard/kernel/system';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableBriefDeps,
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { aSignedUpPerson } from '../test-support/sign-up.ts';

const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
}

const eventStore = createEventStore({
  clock: systemClock,
  ids: systemIdGenerator,
  catalogue: eventCatalogue,
});
const origin = 'http://localhost:5173';
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = () => AbortSignal.timeout(20_000);

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const commit: CommitId = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));
const baseCommit: CommitId = parsed(parseCommitId('ba5e'.padEnd(40, '0')));
const otherCommit: CommitId = parsed(parseCommitId('0dd'.padEnd(40, '0')));

let app: DatabasePool;
let superuser: DatabasePool;
let server: FastifyInstance;

const identityStore = () => createIdentityStore({ pool: app, eventStore, clock: systemClock });

beforeAll(async () => {
  const pool = (connectionString: string): DatabasePool =>
    createPool({
      connectionString,
      applicationName: 'crewboard-server-test',
      onIdleConnectionError: () => undefined,
    });
  app = pool(databaseUrl);
  superuser = pool(superuserUrl);
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        identityStore: identityStore(),
        idempotentWrites: createIdempotentWrites({ pool: app, clock: systemClock }),
      },
      feed: unavailableFeedDeps(),
      projects: {
        ...unavailableProjectDeps(),
        projectStoreIn: (transaction) => projectStoreIn(transaction, eventStore),
        projectReader: createProjectReader({ pool: app, eventStore }),
      },
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: {
        ticketStoreIn: (transaction) => ticketStoreIn(transaction, eventStore),
        blockerStoreIn: (transaction) => blockerStoreIn(transaction, eventStore),
        draftStoreIn: (transaction) => draftStoreIn(transaction, eventStore),
        labelStoreIn: (transaction) => labelStoreIn(transaction, eventStore),
        ticketReader: createTicketReader({ pool: app, eventStore }),
        ticketHistoryReader: createTicketHistoryReader({
          pool: app,
          eventStore,
          catalogue: eventCatalogue,
        }),
        reviewStoreIn: (transaction) => reviewStoreIn(transaction, eventStore),
        reviewReader: createReviewReader({ pool: app, eventStore }),
        // The diff against real git is in repositories/run-diffs.int.test.ts.
        differ: { diff: () => Promise.resolve({ kind: 'diff', files: [] }) },
        ...unavailableBriefDeps(),
      },
    },
  );
}, 60_000);

afterAll(async () => {
  await server.close();
  await Promise.all([app.end(), superuser.end()]);
});

const aKey = () => `example-${crypto.randomUUID()}`;

function post(url: string, cookie: string, key: string, payload: Record<string, unknown>) {
  return server.inject({
    method: 'POST',
    url,
    headers: { origin, cookie: `${sessionCookieName}=${cookie}`, 'idempotency-key': `"${key}"` },
    payload,
  });
}

/** A signed-up person, and a ticket of theirs that its pipeline brought to an open review. */
async function anOpenReview() {
  const person = await aSignedUpPerson(identityStore());
  const project = await post(`/v1/orgs/${person.orgId}/projects`, person.cookie, aKey(), {
    name: 'Example Project',
    key: 'CREW',
  });
  const projectId = parsed(ProjectId.parse(project.json<{ id: string }>().id));
  const projectUrl = `/v1/orgs/${person.orgId}/projects/${projectId}`;
  const ticket = await post(`${projectUrl}/tickets`, person.cookie, aKey(), {
    title: 'Add a greeting',
    lane: 'backend',
  });
  const ticketId = parsed(TicketId.parse(ticket.json<{ id: string }>().id));
  const orgId = parsed(OrgId.parse(person.orgId));
  const reviewId = ReviewId.generate(systemIdGenerator);
  await withOrgTransaction(
    app,
    orgId,
    async (transaction) => {
      const deps = {
        ...{ clock: systemClock, ids: systemIdGenerator, tracer: createRecordingTracer() },
        store: pipelineStoreIn(transaction, eventStore),
      };
      const draft = await deps.store.lockTicket(projectId, ticketId);
      if (draft === undefined) {
        throw new Error('The ticket was not created.');
      }
      const ready = parsed(markReady(deps, draft));
      await deps.store.saveTicket(ready, draft.status, traceId);
      parsed(
        await enterStage(deps, {
          ...{ projectId, ticketId, traceId },
          ...{ from: { status: ready.ticket.status, runId: null }, role: 'human', sentBack: false },
        }),
      );
      parsed(
        await openTicketReview(deps, {
          ...{ projectId, ticketId, traceId, reviewId, stage: 'review' },
          ...{ runId: null, commit, baseCommit },
        }),
      );
    },
    { signal: signal() },
  );
  const reviewUrl = `${projectUrl}/tickets/${ticketId}/reviews/${reviewId}`;
  return {
    ...person,
    orgId,
    ticketId,
    reviewId,
    ticketUrl: `${projectUrl}/tickets/${ticketId}`,
    reviewUrl,
  };
}

/** The organization's review events, oldest first, counted past row-level security. */
async function reviewEvents(orgId: OrgId) {
  const result = await superuser.query<{ type: string; payload: Record<string, unknown> }>(
    "SELECT type, payload FROM events WHERE org_id = $1 AND type LIKE 'ticket.review_%' ORDER BY seq",
    [orgId],
  );
  return result.rows;
}

describe('the review gate against real Postgres', { timeout: 60_000 }, () => {
  it('shows the open review, and approves exactly its commit once, with its event', async () => {
    const alice = await anOpenReview();
    const read = await server.inject({
      url: `${alice.ticketUrl}/review`,
      headers: { cookie: `${sessionCookieName}=${alice.cookie}` },
    });
    expect(read.json()).toMatchObject({ review: { id: alice.reviewId, status: 'open', commit } });

    const key = aKey();
    const first = await post(`${alice.reviewUrl}/approve`, alice.cookie, key, { commit });
    const replayed = await post(`${alice.reviewUrl}/approve`, alice.cookie, key, { commit });

    expect(first.statusCode).toBe(200);
    // Compared as JSON: the stored answer is jsonb, which does not keep the key order.
    expect(replayed.json()).toEqual(first.json());
    expect(replayed.statusCode).toBe(first.statusCode);
    expect(replayed.headers['crewboard-event-seq']).toBe(first.headers['crewboard-event-seq']);
    const events = await reviewEvents(alice.orgId);
    expect(events.map((event) => event.type)).toEqual([
      'ticket.review_opened',
      'ticket.review_decided',
    ]);
    // The event carries IDs and the commit, the outbox's way to the pipeline (ADR 0036).
    expect(events[1]?.payload).toEqual({
      ...{ org_id: alice.orgId, ticket_id: alice.ticketId, review_id: alice.reviewId },
      ...{ project_id: expect.any(String) as unknown, commit, decision: 'approved' },
      decided_by: alice.userId,
    });
  });

  it('keeps a comment out of the event, and refuses a decision on another commit', async () => {
    const bob = await anOpenReview();
    const mismatch = await post(`${bob.reviewUrl}/approve`, bob.cookie, aKey(), {
      commit: otherCommit,
    });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json()).toMatchObject({ code: 'ReviewCommitMismatch' });

    const comment = 'Greet in French too.';
    const changes = await post(`${bob.reviewUrl}/request-changes`, bob.cookie, aKey(), {
      commit,
      comment,
    });
    expect(changes.statusCode).toBe(200);
    const decided = (await reviewEvents(bob.orgId)).at(-1);
    expect(decided?.payload).toMatchObject({ decision: 'changes_requested' });
    expect(JSON.stringify(decided?.payload)).not.toContain(comment);

    const late = await post(`${bob.reviewUrl}/approve`, bob.cookie, aKey(), { commit });
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'ReviewClosed' });
  });

  it('keeps one organization’s reviews from another’s members', async () => {
    const alice = await anOpenReview();
    const mallory = await aSignedUpPerson(identityStore());
    const refused = await post(`${alice.reviewUrl}/approve`, mallory.cookie, aKey(), { commit });

    expect(refused.statusCode).toBe(403);
    expect((await reviewEvents(alice.orgId)).map((event) => event.type)).toEqual([
      'ticket.review_opened',
    ]);
  });
});
