// The brief routes' reads over in-memory storage: a project's briefs a page at a time, and the
// planner's run beside a brief. The decisions are tested over Postgres (planner-session.int.test.ts).
import {
  createInMemoryBriefs,
  createInMemoryIdentityStore,
  createRecordingTracer,
  type InMemoryBriefs,
} from '@crewboard/app/testing';
import { parseOrganizationName, startSession } from '@crewboard/domain';
import { OrgId, PasskeyId, ProjectId, UserId, type Result } from '@crewboard/kernel';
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
import { buildServer } from '../server.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(61));
const origin = 'http://localhost:5173';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

let server: FastifyInstance;
let briefs: InMemoryBriefs;
let cookie: string;
const orgId = OrgId.generate(ids);
const projectId = ProjectId.generate(ids);
const projectPath = `/v1/orgs/${orgId}/projects/${projectId}`;

beforeEach(async () => {
  const identities = createInMemoryIdentityStore();
  const userId = UserId.generate(ids);
  const started = startSession(
    { clock, ids, random: createSeededRandom(3) },
    { userId, passkeyId: PasskeyId.generate(ids) },
  );
  identities.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    session: started.session,
    revokedAtEpochMs: null,
  });
  identities.addMembership(orgId, parsed(parseOrganizationName('Example Org')), userId, 'member');
  cookie = `${sessionCookieName}=${Buffer.from(started.token).toString('base64url')}`;
  briefs = createInMemoryBriefs();
  briefs.addProject(orgId, projectId);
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
        tracer: createRecordingTracer(),
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: {
        ...unavailableTicketDeps(),
        briefStoreIn: (transaction) => briefs.storeFor(transaction.orgId),
        briefReader: briefs.reader,
      },
    },
  );
});

afterEach(async () => {
  await server.close();
});

let keys = 0;

async function submit(title: string): Promise<string> {
  keys += 1;
  clock.advanceMs(1);
  const response = await server.inject({
    method: 'POST',
    url: `${projectPath}/briefs`,
    headers: { origin, cookie, 'idempotency-key': `"example-brief-${String(keys)}"` },
    payload: { title, text: 'Build an example page.' },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}

describe('GET …/projects/{project_id}/briefs', () => {
  it('lists the project’s briefs newest first, a page at a time', async () => {
    const oldest = await submit('First');
    const middle = await submit('Second');
    const newest = await submit('Third');

    const first = await server.inject({
      url: `${projectPath}/briefs?limit=2`,
      headers: { cookie },
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers['crewboard-event-seq']).toBe(String(briefs.events.length));
    const firstPage = first.json<{
      items: { id: string; status: string }[];
      next_cursor: string;
    }>();
    expect(firstPage.items.map((brief) => brief.id)).toEqual([newest, middle]);
    expect(firstPage.items[0]?.status).toBe('planning');

    const second = await server.inject({
      url: `${projectPath}/briefs?limit=2&cursor=${firstPage.next_cursor}`,
      headers: { cookie },
    });
    expect(second.json()).toMatchObject({ items: [{ id: oldest }], next_cursor: null });
  });

  it('refuses a cursor it did not hand out, and a project the organization does not have', async () => {
    const badCursor = await server.inject({
      url: `${projectPath}/briefs?cursor=not-a-cursor`,
      headers: { cookie },
    });
    expect(badCursor.statusCode).toBe(400);
    expect(badCursor.json()).toMatchObject({ code: 'InvalidCursor' });

    const missing = await server.inject({
      url: `/v1/orgs/${orgId}/projects/${ProjectId.generate(ids)}/briefs`,
      headers: { cookie },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('refuses a visitor who is not signed in', async () => {
    expect((await server.inject({ url: `${projectPath}/briefs` })).statusCode).toBe(401);
  });
});

describe('GET …/briefs/{brief_id}', () => {
  it('names no planner run until the planner’s first job is queued', async () => {
    const briefId = await submit('A notes page');

    const response = await server.inject({
      url: `${projectPath}/briefs/${briefId}`,
      headers: { cookie },
    });

    expect(response.json()).toMatchObject({ latest_proposal: null, planner_run_id: null });
  });
});
