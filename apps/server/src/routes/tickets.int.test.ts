import {
  blockerStoreIn,
  draftStoreIn,
  labelStoreIn,
  createEventStore,
  createIdempotentWrites,
  createIdentityStore,
  createPool,
  createProjectReader,
  createTicketHistoryReader,
  createTicketReader,
  projectStoreIn,
  ticketStoreIn,
  type DatabasePool,
} from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import type { OrgId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator } from '@crewboard/kernel/system';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableBriefDeps,
  unavailableReviewDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { aSignedUpPerson } from '../test-support/sign-up.ts';

// Runs against the migrated Compose stack, like projects.int.test.ts: people sign up for real, so
// sessions, memberships, idempotency records and row-level security are Postgres's own. The
// superuser pool only counts what was written.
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
        ...unavailableReviewDeps(),
        ...unavailableBriefDeps(),
      },
    },
  );
});

afterAll(async () => {
  await server.close();
  await Promise.all([app.end(), superuser.end()]);
});

/** What was written for the organization, counted past row-level security. */
async function written(orgId: OrgId) {
  const count = async (table: string) => {
    const result = await superuser.query<{ count: string }>(
      `SELECT count(*) FROM ${table} WHERE org_id = $1`,
      [orgId],
    );
    return Number(result.rows[0]?.count);
  };
  return { tickets: await count('tickets'), events: await count('events') };
}

const aKey = () => `example-${crypto.randomUUID()}`;

function post(url: string, cookie: string, key: string, payload: Record<string, unknown>) {
  return server.inject({
    method: 'POST',
    url,
    headers: { origin, cookie: `${sessionCookieName}=${cookie}`, 'idempotency-key': `"${key}"` },
    payload,
  });
}

/** A signed-up person whose organization has one project: events 1 and 2 from sign-up, 3 from it. */
async function aPersonWithAProject() {
  const person = await aSignedUpPerson(identityStore());
  const project = await post(`/v1/orgs/${person.orgId}/projects`, person.cookie, aKey(), {
    name: 'Example Project',
    key: 'CREW',
  });
  expect(project.statusCode).toBe(201);
  const projectId = project.json<{ id: string }>().id;
  return { ...person, ticketsUrl: `/v1/orgs/${person.orgId}/projects/${projectId}/tickets` };
}

const aTicket = { title: 'Add a health endpoint', lane: 'backend' };

describe('creating tickets against real Postgres', { timeout: 60_000 }, () => {
  it('creates a draft at seq 4 and replays it under the same key without writing again', async () => {
    const alice = await aPersonWithAProject();
    const key = aKey();
    const first = await post(alice.ticketsUrl, alice.cookie, key, aTicket);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ status: 'draft', title: 'Add a health endpoint' });
    expect(first.headers['crewboard-event-seq']).toBe('4');

    const replay = await post(alice.ticketsUrl, alice.cookie, key, aTicket);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.headers['crewboard-event-seq']).toBe('4');
    expect(replay.headers['location']).toBe(first.headers['location']);
    expect(replay.json()).toEqual(first.json());
    expect(await written(alice.orgId)).toEqual({ tickets: 1, events: 4 });
  });

  it('refuses another organization’s project with 404, and replays the refusal', async () => {
    const alice = await aPersonWithAProject();
    const bob = await aPersonWithAProject();
    const bobsProject = bob.ticketsUrl.split('/projects/')[1] ?? '';
    const url = `/v1/orgs/${alice.orgId}/projects/${bobsProject}`;
    const key = aKey();

    const refused = await post(url, alice.cookie, key, aTicket);
    expect(refused.statusCode).toBe(404);
    expect(refused.json()).toMatchObject({ code: 'ProjectNotFound' });
    const replay = await post(url, alice.cookie, key, aTicket);
    expect(replay.statusCode).toBe(404);
    expect(replay.headers['idempotent-replayed']).toBe('true');

    expect(await written(alice.orgId)).toEqual({ tickets: 0, events: 3 });
    expect(await written(bob.orgId)).toEqual({ tickets: 0, events: 3 });
  });

  it('refuses a person outside the organization, and an unknown lane, writing nothing', async () => {
    const alice = await aPersonWithAProject();
    const bob = await aPersonWithAProject();

    const intruding = await post(alice.ticketsUrl, bob.cookie, aKey(), aTicket);
    expect(intruding.statusCode).toBe(403);
    const unknownLane = await post(alice.ticketsUrl, alice.cookie, aKey(), {
      ...aTicket,
      lane: 'qa',
    });
    expect(unknownLane.statusCode).toBe(422);
    expect(unknownLane.json()).toMatchObject({ code: 'UnknownLane' });

    expect(await written(alice.orgId)).toEqual({ tickets: 0, events: 3 });
  });
});

function get(url: string, cookie: string) {
  return server.inject({
    method: 'GET',
    url,
    headers: { cookie: `${sessionCookieName}=${cookie}` },
  });
}

describe('reading tickets against real Postgres', { timeout: 60_000 }, () => {
  it('lists and gets a created ticket, each with the seq of its own snapshot', async () => {
    const alice = await aPersonWithAProject();
    const created = await post(alice.ticketsUrl, alice.cookie, aKey(), aTicket);
    expect(created.statusCode).toBe(201);

    const listed = await get(alice.ticketsUrl, alice.cookie);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ items: [created.json()], next_cursor: null });
    expect(listed.headers['crewboard-event-seq']).toBe('4');

    const one = await get(`${alice.ticketsUrl}/${created.json<{ id: string }>().id}`, alice.cookie);
    expect(one.statusCode).toBe(200);
    expect(one.json()).toEqual(created.json());
    expect(one.headers['crewboard-event-seq']).toBe('4');
  });

  it('pages through a project’s tickets with the cursor it returns', async () => {
    const alice = await aPersonWithAProject();
    for (let index = 0; index < 3; index += 1) {
      expect((await post(alice.ticketsUrl, alice.cookie, aKey(), aTicket)).statusCode).toBe(201);
    }
    const first = await get(`${alice.ticketsUrl}?limit=2`, alice.cookie);
    const firstPage = first.json<{ items: { id: string }[]; next_cursor: string }>();
    expect(firstPage.items).toHaveLength(2);
    const second = await get(
      `${alice.ticketsUrl}?limit=2&cursor=${firstPage.next_cursor}`,
      alice.cookie,
    );
    const secondPage = second.json<{ items: { id: string }[]; next_cursor: string | null }>();
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.next_cursor).toBeNull();
    expect(new Set([...firstPage.items, ...secondPage.items].map((item) => item.id)).size).toBe(3);
  });

  it('answers 404 for another organization’s project, and 403 to a non-member', async () => {
    const alice = await aPersonWithAProject();
    const bob = await aPersonWithAProject();
    const bobsProject = bob.ticketsUrl.split('/projects/')[1] ?? '';
    const across = await get(`/v1/orgs/${alice.orgId}/projects/${bobsProject}`, alice.cookie);
    expect(across.statusCode).toBe(404);
    expect(across.json()).toMatchObject({ code: 'ProjectNotFound' });
    expect((await get(alice.ticketsUrl, bob.cookie)).statusCode).toBe(403);
  });
});

function changeBlocker(method: 'PUT' | 'DELETE', url: string, cookie: string, key = aKey()) {
  return server.inject({
    method,
    url,
    headers: { origin, cookie: `${sessionCookieName}=${cookie}`, 'idempotency-key': `"${key}"` },
  });
}

/** Two tickets in a person's project, and the URL that makes the first wait for the second. */
async function twoTickets() {
  const alice = await aPersonWithAProject();
  const [first, second] = [
    await post(alice.ticketsUrl, alice.cookie, aKey(), aTicket),
    await post(alice.ticketsUrl, alice.cookie, aKey(), aTicket),
  ].map((created) => created.json<{ id: string }>().id);
  return {
    alice,
    first: first ?? '',
    second: second ?? '',
    url: (ticket = first, blocker = second) =>
      `${alice.ticketsUrl}/${ticket ?? ''}/blockers/${blocker ?? ''}`,
  };
}

describe('changing blockers against real Postgres', { timeout: 60_000 }, () => {
  it('adds, replays, reads and removes a blocker, each change with its own event', async () => {
    const { alice, first, second, url } = await twoTickets();
    const key = aKey();
    const added = await changeBlocker('PUT', url(), alice.cookie, key);
    expect(added.statusCode).toBe(200);
    expect(added.json()).toMatchObject({ id: first, blocker_ids: [second] });
    // Sign-up 1 and 2, the project 3, the tickets 4 and 5.
    expect(added.headers['crewboard-event-seq']).toBe('6');

    const replay = await changeBlocker('PUT', url(), alice.cookie, key);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(await written(alice.orgId)).toEqual({ tickets: 2, events: 6 });

    const one = await get(`${alice.ticketsUrl}/${first}`, alice.cookie);
    expect(one.json()).toMatchObject({ blocker_ids: [second] });

    const removed = await changeBlocker('DELETE', url(), alice.cookie);
    expect(removed.json()).toMatchObject({ blocker_ids: [] });
    expect(removed.headers['crewboard-event-seq']).toBe('7');
    const again = await changeBlocker('DELETE', url(), alice.cookie);
    expect(again.statusCode).toBe(200);
    expect(again.headers['crewboard-event-seq']).toBe('7');
  });

  it('refuses the edge that would close a cycle with 409, and a ticket elsewhere with 404', async () => {
    const { alice, first, second, url } = await twoTickets();
    expect((await changeBlocker('PUT', url(), alice.cookie)).statusCode).toBe(200);
    const back = await changeBlocker('PUT', url(second, first), alice.cookie);
    expect(back.statusCode).toBe(409);
    expect(back.json()).toMatchObject({ code: 'CycleDetected', cycle: [second, first, second] });

    const bob = await twoTickets();
    const across = await changeBlocker('PUT', url(first, bob.first), alice.cookie);
    expect(across.statusCode).toBe(404);
    expect(across.json()).toMatchObject({ code: 'TicketNotFound' });
    expect(await written(alice.orgId)).toEqual({ tickets: 2, events: 6 });
  });
});

describe('writing a draft against real Postgres', { timeout: 60_000 }, () => {
  it('edits it with its ETag, labels it, and shows each change in its history', async () => {
    const { alice, first, second } = await twoTickets();
    const url = `${alice.ticketsUrl}/${first}`;
    const { etag } = (await get(url, alice.cookie)).headers;
    const edit = (key: string, title: string) =>
      server.inject({
        method: 'PUT',
        url,
        headers: {
          ...{ origin, cookie: `${sessionCookieName}=${alice.cookie}` },
          ...{ 'idempotency-key': `"${key}"`, 'if-match': etag },
        },
        payload: {
          ...{ title, description: 'Say hello.', lane: 'docs' },
          ...{ acceptance_criteria: ['It says hello, once'], blocker_ids: [second] },
        },
      });
    const key = aKey();
    const edited = await edit(key, 'Greet people');
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({
      ...{ title: 'Greet people', lane: 'docs', revision: 2, blocker_ids: [second] },
      acceptance_criteria: ['It says hello, once'],
    });
    expect((await edit(key, 'Greet people')).headers['idempotent-replayed']).toBe('true');
    const late = await edit(aKey(), 'Overwritten');
    expect(late.statusCode).toBe(412);
    expect(late.json()).toMatchObject({ code: 'TicketChanged' });

    const labelled = await changeBlocker('PUT', `${url}/labels/front%2Fend`, alice.cookie);
    expect(labelled.json()).toMatchObject({ labels: ['front/end'], revision: 2 });
    expect((await get(url, alice.cookie)).json()).toEqual(labelled.json());
    const history = (await get(`${url}/events`, alice.cookie)).json<{
      items: { type: string }[];
    }>();
    expect(history.items.map((event) => event.type)).toEqual([
      ...['ticket.edited', 'ticket.blocker_added', 'ticket.edited', 'ticket.created'],
    ]);
  });
});

describe('reading a ticket’s history against real Postgres', { timeout: 60_000 }, () => {
  it('answers the events the API wrote about the ticket, newest first', async () => {
    const alice = await aPersonWithAProject();
    const waiting = await post(alice.ticketsUrl, alice.cookie, aKey(), aTicket);
    const blocker = await post(alice.ticketsUrl, alice.cookie, aKey(), aTicket);
    const [waitingId, blockerId] = [waiting, blocker].map(
      (response) => response.json<{ id: string }>().id,
    );
    const added = await server.inject({
      method: 'PUT',
      url: `${alice.ticketsUrl}/${String(waitingId)}/blockers/${String(blockerId)}`,
      headers: {
        origin,
        cookie: `${sessionCookieName}=${alice.cookie}`,
        'idempotency-key': `"${aKey()}"`,
      },
    });
    expect(added.statusCode).toBe(200);

    const history = await get(`${alice.ticketsUrl}/${String(waitingId)}/events`, alice.cookie);
    expect(history.statusCode).toBe(200);
    expect(history.headers['crewboard-event-seq']).toBe('6');
    const { items, next_cursor } = history.json<{
      items: { seq: number; type: string; payload: Record<string, unknown> }[];
      next_cursor: unknown;
    }>();
    expect(items.map((event) => [event.seq, event.type])).toEqual([
      [6, 'ticket.blocker_added'],
      [4, 'ticket.created'],
    ]);
    expect(items.every((event) => event.payload['ticket_id'] === waitingId)).toBe(true);
    expect(next_cursor).toBeNull();
  });
});
