import { createProject } from '@crewboard/app';
import {
  createInMemoryIdentityStore,
  createInMemoryProjectReader,
  createInMemoryProjectStore,
  createInMemoryTicketHistory,
  createInMemoryTicketReader,
  createInMemoryTickets,
  createRecordingTracer,
  type InMemoryIdentityStore,
  type InMemoryProjectStore,
  type InMemoryTicketHistory,
  type InMemoryTickets,
  type RecordingTracer,
} from '@crewboard/app/testing';
import {
  maxLabelLength,
  maxLabelsPerTicket,
  parseOrganizationName,
  startSession,
} from '@crewboard/domain';
import { EventId, OrgId, PasskeyId, ProjectId, RunId, TicketId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(45);
const ids = createSeededIdGenerator(clock, random);
const origin = 'http://localhost:5173';
const traceId = '0af7651916cd43dd8448eb211c80319c';

let server: FastifyInstance;
let identities: InMemoryIdentityStore;
let projects: InMemoryProjectStore;
let tickets: InMemoryTickets;
let history: InMemoryTicketHistory;
let tracer: RecordingTracer;

beforeEach(async () => {
  identities = createInMemoryIdentityStore();
  projects = createInMemoryProjectStore();
  tickets = createInMemoryTickets(projects);
  history = createInMemoryTicketHistory(projects, tickets);
  tracer = createRecordingTracer();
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
        traceId: () => traceId,
        tracer,
      },
      feed: unavailableFeedDeps(),
      projects: {
        ...unavailableProjectDeps(),
        projectStoreIn: () => projects,
        projectReader: createInMemoryProjectReader(projects),
      },
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: {
        ticketStoreIn: (transaction) => tickets.storeIn(transaction.orgId),
        blockerStoreIn: (transaction) => tickets.blockerStoreIn(transaction.orgId),
        draftStoreIn: (transaction) => tickets.draftStoreIn(transaction.orgId),
        labelStoreIn: (transaction) => tickets.labelStoreIn(transaction.orgId),
        ticketReader: createInMemoryTicketReader(projects, tickets),
        ticketHistoryReader: history,
        ...unavailableReviewDeps(),
        ...unavailableBriefDeps(),
      },
    },
  );
});

afterEach(async () => {
  await server.close();
});

/** A person signed in to a new organization they are a member of, which has one project. */
async function aMemberWithAProject() {
  const orgId = OrgId.generate(ids);
  const userId = UserId.generate(ids);
  const started = startSession(
    { clock, ids, random },
    { userId, passkeyId: PasskeyId.generate(ids) },
  );
  identities.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    session: started.session,
    revokedAtEpochMs: null,
  });
  const name = parseOrganizationName('Example Org');
  if (!name.ok) {
    throw new Error('Expected a valid organization name.');
  }
  identities.addMembership(orgId, name.value, userId, 'member');
  const project = await createProject(
    { clock, ids, store: projects, tracer: createRecordingTracer() },
    { orgId, createdBy: userId, name: 'Example Project', key: 'CREW', seed: undefined, traceId },
  );
  if (!project.ok) {
    throw new Error('Expected the project to be created.');
  }
  return {
    orgId,
    userId,
    projectId: project.value.project.id,
    cookie: Buffer.from(started.token).toString('base64url'),
  };
}

let keys = 0;

function createTicket(
  path: { orgId: string; projectId: string },
  caller: { cookie?: string; key?: string },
  payload: Record<string, unknown> = {
    title: 'Add a health endpoint',
    description: 'Answer GET /healthz with 200.',
    lane: 'backend',
  },
): Promise<LightMyRequestResponse> {
  keys += 1;
  return server.inject({
    method: 'POST',
    url: `/v1/orgs/${path.orgId}/projects/${path.projectId}/tickets`,
    headers: {
      origin,
      ...(caller.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${caller.cookie}` }),
      'idempotency-key': caller.key ?? `"example-key-${String(keys)}"`,
    },
    payload,
  });
}

describe('POST /v1/orgs/{org_id}/projects/{project_id}/tickets', () => {
  it('creates a draft, with its Location and the seq of its event', async () => {
    const member = await aMemberWithAProject();
    const response = await createTicket(member, member);

    expect(response.statusCode).toBe(201);
    const ticket = tickets.tickets[0];
    expect(response.json()).toStrictEqual({
      status: 'draft',
      id: ticket?.id,
      key: 'CREW-1',
      project_id: member.projectId,
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200.',
      lane: 'backend',
      acceptance_criteria: [],
      labels: [],
      revision: 1,
      created_at: '2027-01-15T08:00:00.000Z',
      blocker_ids: [],
    });
    expect(response.headers['location']).toBe(
      `/v1/orgs/${member.orgId}/projects/${member.projectId}/tickets/${String(ticket?.id)}`,
    );
    // The project's event is 1, so the ticket's is 2.
    expect(response.headers['crewboard-event-seq']).toBe('2');
    expect(projects.events.get(member.orgId)?.at(-1)).toEqual({
      type: 'TicketCreated',
      seq: 2,
      traceId,
    });
    expect(tracer.spans.map((span) => span.name)).toContain('app.createTicket');
  });

  it('trims the title and starts with an empty description when none is sent', async () => {
    const member = await aMemberWithAProject();
    const response = await createTicket(member, member, {
      title: '  Write the README ',
      lane: 'docs',
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      title: 'Write the README',
      description: '',
      lane: 'docs',
    });
  });

  it('replays the same response, headers included, for a repeated key', async () => {
    const member = await aMemberWithAProject();
    const first = await createTicket(member, { ...member, key: '"example-repeat"' });
    const again = await createTicket(member, { ...member, key: '"example-repeat"' });

    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(again.headers['location']).toBe(first.headers['location']);
    expect(again.headers['crewboard-event-seq']).toBe('2');
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(tickets.tickets).toHaveLength(1);
  });

  it('refuses a project the organization does not have with 404 ProjectNotFound', async () => {
    const member = await aMemberWithAProject();
    const response = await createTicket(
      { orgId: member.orgId, projectId: ProjectId.generate(ids) },
      member,
    );
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({ code: 'ProjectNotFound' });
    expect(response.headers['crewboard-event-seq']).toBeUndefined();
    expect(tickets.tickets).toEqual([]);
  });

  it('refuses another organization’s project with 404, never revealing that it exists', async () => {
    const member = await aMemberWithAProject();
    const other = await aMemberWithAProject();
    const response = await createTicket(
      { orgId: member.orgId, projectId: other.projectId },
      member,
    );
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'ProjectNotFound' });
    expect(tickets.tickets).toEqual([]);
  });

  it('refuses a project ID that is not an ID with 400 InvalidId', async () => {
    const member = await aMemberWithAProject();
    const response = await createTicket({ orgId: member.orgId, projectId: 'not-an-id' }, member);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidId' });
  });

  it.each([
    ['a blank title', { title: '  ', lane: 'backend' }, 'InvalidName'],
    [
      // A NUL never gets this far: the body's fingerprint refuses it with 400 first.
      'a description with an escape character',
      { title: 'Example', description: 'colour\u001b[31m', lane: 'backend' },
      'InvalidTicketDescription',
    ],
    ['the QA lane', { title: 'Example', lane: 'qa' }, 'UnknownLane'],
  ])('refuses %s with 422', async (_case, payload, code) => {
    const member = await aMemberWithAProject();
    const response = await createTicket(member, member, payload);
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code });
    expect(tickets.tickets).toEqual([]);
  });

  it.each([
    ['without a title', { lane: 'backend' }],
    ['without a lane', { title: 'Example' }],
    ['with a title far past any limit', { title: 'a'.repeat(801), lane: 'backend' }],
  ])('refuses a body %s with 400', async (_case, payload) => {
    const member = await aMemberWithAProject();
    const response = await createTicket(member, member, payload);
    expect(response.statusCode).toBe(400);
    expect(tickets.tickets).toEqual([]);
  });

  it('refuses a person who is not a member of the organization in the path', async () => {
    const member = await aMemberWithAProject();
    const other = await aMemberWithAProject();
    const response = await createTicket(other, member);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'NotAMember' });
    expect(tickets.tickets).toEqual([]);
  });

  it('refuses a request without a session', async () => {
    const member = await aMemberWithAProject();
    const response = await createTicket(member, {});
    expect(response.statusCode).toBe(401);
    expect(tickets.tickets).toEqual([]);
  });
});

function read(url: string, caller: { cookie?: string; orgHeader?: string }) {
  return server.inject({
    method: 'GET',
    url,
    headers: {
      ...(caller.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${caller.cookie}` }),
      ...(caller.orgHeader === undefined ? {} : { 'crewboard-org-id': caller.orgHeader }),
    },
  });
}

const ticketsUrl = (path: { orgId: string; projectId: string }) =>
  `/v1/orgs/${path.orgId}/projects/${path.projectId}/tickets`;

/** Creates `count` tickets through the API, returning their IDs in id order. */
async function someTickets(
  member: { orgId: OrgId; projectId: ProjectId; cookie: string },
  count: number,
) {
  for (let index = 0; index < count; index += 1) {
    const created = await createTicket(member, member, {
      title: `Example ticket ${String(index)}`,
      lane: 'frontend',
    });
    expect(created.statusCode).toBe(201);
  }
  return tickets.tickets
    .filter((ticket) => ticket.projectId === member.projectId)
    .map((ticket) => ticket.id)
    .toSorted();
}

describe('GET /v1/orgs/{org_id}/projects/{project_id}/tickets', () => {
  it('returns a page of tickets, the next cursor and the organization’s event seq', async () => {
    const member = await aMemberWithAProject();
    const created = await someTickets(member, 3);
    const response = await read(`${ticketsUrl(member)}?limit=2`, member);

    expect(response.statusCode).toBe(200);
    const body = response.json<{ items: { id: string; status: string }[]; next_cursor: string }>();
    expect(body.items.map((item) => item.id)).toEqual(created.slice(0, 2));
    expect(body.items.map((item) => item.status)).toEqual(['draft', 'draft']);
    expect(body.next_cursor).toEqual(expect.any(String));
    // The project's event is 1; the tickets' are 2 to 4.
    expect(response.headers['crewboard-event-seq']).toBe('4');
  });

  it('follows the cursors to every ticket exactly once, ending with a null cursor', async () => {
    const member = await aMemberWithAProject();
    const created = await someTickets(member, 5);
    const seen: string[] = [];
    let query = '?limit=2';
    for (;;) {
      const response = await read(`${ticketsUrl(member)}${query}`, member);
      expect(response.statusCode).toBe(200);
      const body = response.json<{ items: { id: string }[]; next_cursor: string | null }>();
      seen.push(...body.items.map((item) => item.id));
      if (body.next_cursor === null) {
        break;
      }
      query = `?limit=2&cursor=${body.next_cursor}`;
    }
    expect(seen).toEqual(created);
  });

  it('returns 50 tickets when no limit is given, and accepts a limit of 100', async () => {
    const member = await aMemberWithAProject();
    await someTickets(member, 51);
    const byDefault = await read(ticketsUrl(member), member);
    expect(byDefault.json<{ items: unknown[] }>().items).toHaveLength(50);
    const largest = await read(`${ticketsUrl(member)}?limit=100`, member);
    expect(largest.json<{ items: unknown[] }>().items).toHaveLength(51);
  });

  it('returns an empty last page for a project with no tickets', async () => {
    const member = await aMemberWithAProject();
    const response = await read(ticketsUrl(member), member);
    expect(response.json()).toEqual({ items: [], next_cursor: null });
    expect(response.headers['crewboard-event-seq']).toBe('1');
  });

  it.each(['0', '101', '1.5', 'many'])('refuses a limit of %s with 400', async (limit) => {
    const member = await aMemberWithAProject();
    const response = await read(`${ticketsUrl(member)}?limit=${limit}`, member);
    expect(response.statusCode).toBe(400);
    expect(tracer.spans.map((span) => span.name)).not.toContain('app.listTickets');
  });

  it.each([
    ['not base64url', '!!!'],
    [
      'without the version',
      Buffer.from('01936d8a-0000-7000-8000-000000000001').toString('base64url'),
    ],
    ['not naming an ID', Buffer.from('v1:example').toString('base64url')],
  ])('refuses a cursor %s with 400 InvalidCursor', async (_case, cursor) => {
    const member = await aMemberWithAProject();
    const response = await read(`${ticketsUrl(member)}?cursor=${cursor}`, member);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidCursor' });
  });

  it('refuses a project the organization does not have with 404 ProjectNotFound', async () => {
    const member = await aMemberWithAProject();
    const response = await read(
      ticketsUrl({ orgId: member.orgId, projectId: ProjectId.generate(ids) }),
      member,
    );
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'ProjectNotFound' });
    expect(response.headers['crewboard-event-seq']).toBeUndefined();
  });

  it('refuses a project ID that is not an ID with 400 InvalidId', async () => {
    const member = await aMemberWithAProject();
    const response = await read(
      ticketsUrl({ orgId: member.orgId, projectId: 'not-an-id' }),
      member,
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidId' });
  });

  it('refuses another organization’s project with 404, never revealing that it exists', async () => {
    const member = await aMemberWithAProject();
    const other = await aMemberWithAProject();
    await someTickets(other, 1);
    const response = await read(
      ticketsUrl({ orgId: member.orgId, projectId: other.projectId }),
      member,
    );
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'ProjectNotFound' });
  });

  it('refuses a person who is not a member, and a request without a session', async () => {
    const member = await aMemberWithAProject();
    const other = await aMemberWithAProject();
    expect((await read(ticketsUrl(other), member)).statusCode).toBe(403);
    expect((await read(ticketsUrl(member), {})).statusCode).toBe(401);
  });

  it('refuses a Crewboard-Org-Id header naming another organization than the path', async () => {
    const member = await aMemberWithAProject();
    const response = await read(ticketsUrl(member), {
      ...member,
      orgHeader: OrgId.generate(ids),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'OrganizationMismatch' });
  });
});

describe('GET /v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}', () => {
  it('returns the ticket in its state, with the organization’s event seq', async () => {
    const member = await aMemberWithAProject();
    const created = await createTicket(member, member);
    const ticketId = created.json<{ id: string }>().id;
    const response = await read(`${ticketsUrl(member)}/${ticketId}`, member);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toStrictEqual(created.json());
    expect(response.headers['crewboard-event-seq']).toBe('2');
  });

  it('refuses a ticket the project does not have with 404 TicketNotFound', async () => {
    const member = await aMemberWithAProject();
    const response = await read(`${ticketsUrl(member)}/${TicketId.generate(ids)}`, member);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'TicketNotFound' });
    expect(response.headers['crewboard-event-seq']).toBeUndefined();
  });

  it('refuses another organization’s ticket as if its project did not exist', async () => {
    const member = await aMemberWithAProject();
    const other = await aMemberWithAProject();
    const [ticketId] = await someTickets(other, 1);
    const response = await read(
      `${ticketsUrl({ orgId: member.orgId, projectId: other.projectId })}/${String(ticketId)}`,
      member,
    );
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'ProjectNotFound' });
  });

  it('refuses a ticket ID that is not an ID with 400 InvalidId', async () => {
    const member = await aMemberWithAProject();
    const response = await read(`${ticketsUrl(member)}/not-an-id`, member);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidId' });
  });

  it('refuses a person who is not a member, and a request without a session', async () => {
    const member = await aMemberWithAProject();
    const other = await aMemberWithAProject();
    const [ticketId] = await someTickets(other, 1);
    expect((await read(`${ticketsUrl(other)}/${String(ticketId)}`, member)).statusCode).toBe(403);
    expect((await read(`${ticketsUrl(other)}/${String(ticketId)}`, {})).statusCode).toBe(401);
  });
});

function changeBlocker(
  method: 'PUT' | 'DELETE',
  member: { orgId: string; projectId: string; cookie?: string },
  ticketId: string,
  blockerId: string,
  key?: string,
): Promise<LightMyRequestResponse> {
  keys += 1;
  return server.inject({
    method,
    url: `${ticketsUrl(member)}/${ticketId}/blockers/${blockerId}`,
    headers: {
      origin,
      ...(member.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${member.cookie}` }),
      'idempotency-key': key ?? `"example-key-${String(keys)}"`,
    },
  });
}

describe('PUT and DELETE /v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/blockers/{blocker_id}', () => {
  it('adds a blocker, answering the ticket with it and the seq of its event', async () => {
    const member = await aMemberWithAProject();
    const [a, b] = await someTickets(member, 2);
    const response = await changeBlocker('PUT', member, a ?? '', b ?? '');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: a, status: 'draft', blocker_ids: [b] });
    // The project's event is 1, the tickets' 2 and 3.
    expect(response.headers['crewboard-event-seq']).toBe('4');
    expect(projects.events.get(member.orgId)?.at(-1)?.type).toBe('ticket.blocker_added');
  });

  it('shows the blocker on the list and on the ticket, and an empty list on a new ticket', async () => {
    const member = await aMemberWithAProject();
    const [a, b] = await someTickets(member, 2);
    await changeBlocker('PUT', member, a ?? '', b ?? '');
    const list = await read(ticketsUrl(member), member);
    expect(list.json<{ items: unknown[] }>().items).toEqual([
      expect.objectContaining({ id: a, blocker_ids: [b] }),
      expect.objectContaining({ id: b, blocker_ids: [] }),
    ]);
    const one = await read(`${ticketsUrl(member)}/${a ?? ''}`, member);
    expect(one.json()).toMatchObject({ blocker_ids: [b] });
    const created = await createTicket(member, member);
    expect(created.json()).toMatchObject({ blocker_ids: [] });
  });

  it('answers 200 with the latest seq and records nothing when nothing changes', async () => {
    const member = await aMemberWithAProject();
    const [a, b] = await someTickets(member, 2);
    await changeBlocker('PUT', member, a ?? '', b ?? '');
    const again = await changeBlocker('PUT', member, a ?? '', b ?? '');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ blocker_ids: [b] });
    expect(again.headers['crewboard-event-seq']).toBe('4');
    const absent = await changeBlocker('DELETE', member, b ?? '', a ?? '');
    expect(absent.statusCode).toBe(200);
    expect(absent.json()).toMatchObject({ id: b, blocker_ids: [] });
    expect(absent.headers['crewboard-event-seq']).toBe('4');
    expect(projects.events.get(member.orgId)).toHaveLength(4);
  });

  it('removes a blocker, answering the ticket without it and the seq of its event', async () => {
    const member = await aMemberWithAProject();
    const [a, b] = await someTickets(member, 2);
    await changeBlocker('PUT', member, a ?? '', b ?? '');
    const response = await changeBlocker('DELETE', member, a ?? '', b ?? '');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: a, blocker_ids: [] });
    expect(response.headers['crewboard-event-seq']).toBe('5');
    expect(projects.events.get(member.orgId)?.at(-1)?.type).toBe('ticket.blocker_removed');
  });

  it('replays a change under the same key without making it again', async () => {
    const member = await aMemberWithAProject();
    const [a, b] = await someTickets(member, 2);
    const first = await changeBlocker('PUT', member, a ?? '', b ?? '', '"example-blocker-key"');
    await changeBlocker('DELETE', member, a ?? '', b ?? '');
    const replay = await changeBlocker('PUT', member, a ?? '', b ?? '', '"example-blocker-key"');
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toEqual(first.json());
    expect(tickets.blockers.has(a as TicketId)).toBe(false);
  });

  it('refuses a blocker that would close a cycle with 409 CycleDetected, listing it', async () => {
    const member = await aMemberWithAProject();
    const [a, b, c] = await someTickets(member, 3);
    await changeBlocker('PUT', member, a ?? '', b ?? '');
    await changeBlocker('PUT', member, b ?? '', c ?? '');
    const response = await changeBlocker('PUT', member, c ?? '', a ?? '');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'CycleDetected', cycle: [c, a, b, c] });
  });

  it('refuses a ticket waiting for itself with 422 SelfDependency', async () => {
    const member = await aMemberWithAProject();
    const [a] = await someTickets(member, 1);
    const response = await changeBlocker('PUT', member, a ?? '', a ?? '');
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'SelfDependency' });
  });

  it.each(['PUT', 'DELETE'] as const)(
    '%s refuses a blocker the project lacks with 404 TicketNotFound, naming it',
    async (method) => {
      const member = await aMemberWithAProject();
      const [a] = await someTickets(member, 1);
      const missing = TicketId.generate(ids);
      const response = await changeBlocker(method, member, a ?? '', missing);
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        code: 'TicketNotFound',
        detail: `The project has no ticket ${missing}.`,
      });
    },
  );

  it('refuses a project the organization does not have with 404 ProjectNotFound', async () => {
    const member = await aMemberWithAProject();
    const [a, b] = await someTickets(member, 2);
    const response = await changeBlocker(
      'PUT',
      { ...member, projectId: ProjectId.generate(ids) },
      a ?? '',
      b ?? '',
    );
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'ProjectNotFound' });
  });

  it.each([
    ['project', 0],
    ['ticket', 1],
    ['blocker', 2],
  ] as const)('refuses a %s ID that is not an ID with 400 InvalidId', async (_case, position) => {
    const member = await aMemberWithAProject();
    const [a = '', b = ''] = await someTickets(member, 2);
    const path = [member.projectId as string, a, b].map((id, index) =>
      index === position ? 'not-an-id' : id,
    );
    const response = await changeBlocker(
      'PUT',
      { ...member, projectId: path[0] ?? '' },
      path[1] ?? '',
      path[2] ?? '',
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidId' });
  });

  it('refuses a caller who is not signed in with 401, changing nothing', async () => {
    const member = await aMemberWithAProject();
    const [a, b] = await someTickets(member, 2);
    const anonymous = { orgId: member.orgId, projectId: member.projectId };
    const response = await changeBlocker('PUT', anonymous, a ?? '', b ?? '');
    expect(response.statusCode).toBe(401);
    expect(tickets.blockers.size).toBe(0);
  });
});

/** What the edit dialog sends: every field of the draft. */
const anEdit = {
  title: 'Add a health route',
  description: 'Answer GET /healthz.',
  lane: 'infra',
  acceptance_criteria: ['GET /healthz answers 200.'],
  blocker_ids: [] as string[],
};

/** Edits a draft with a body, or marks it ready without one. */
function changeDraft(
  member: { orgId: string; projectId: string; cookie?: string },
  ticketId: string,
  ifMatch: string | undefined,
  body?: Record<string, unknown>,
  key?: string,
): Promise<LightMyRequestResponse> {
  keys += 1;
  const url = `${ticketsUrl(member)}/${ticketId}`;
  return server.inject({
    ...(body === undefined
      ? { method: 'POST', url: `${url}/ready` }
      : { method: 'PUT', url, payload: body }),
    headers: {
      origin,
      ...(member.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${member.cookie}` }),
      ...(ifMatch === undefined ? {} : { 'if-match': ifMatch }),
      'idempotency-key': key ?? `"example-key-${String(keys)}"`,
    },
  });
}

describe('PUT /v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}', () => {
  it('replaces the draft read with that ETag, and answers its next revision', async () => {
    const member = await aMemberWithAProject();
    const [a = '', b = ''] = await someTickets(member, 2);
    const found = await read(`${ticketsUrl(member)}/${a}`, member);
    expect(found.headers['etag']).toBe('"1"');
    const edited = await changeDraft(member, a, '"1"', { ...anEdit, blocker_ids: [b] });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({ ...anEdit, blocker_ids: [b], revision: 2 });
    // The project's event is 1, the tickets' 2 and 3, the edit's 4 and its blocker's 5.
    expect(edited.headers['crewboard-event-seq']).toBe('5');
    expect((await read(`${ticketsUrl(member)}/${a}`, member)).headers['etag']).toBe('"2"');
  });

  it('answers 412 to the second of two people, and keeps the first’s text', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    await changeDraft(member, a, '"1"', anEdit);
    const second = await changeDraft(member, a, '"1"', { ...anEdit, title: 'Mine' });
    expect(second.statusCode).toBe(412);
    expect(second.json()).toMatchObject({ code: 'TicketChanged' });
    expect((await changeDraft(member, a, '"mine"', anEdit)).statusCode).toBe(412);
    expect(tickets.tickets[0]?.title).toBe(anEdit.title);
  });

  it('answers 428 without If-Match, and 409 once the ticket is ready', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    const missing = await changeDraft(member, a, undefined, anEdit);
    expect(missing.statusCode).toBe(428);
    expect(missing.json()).toMatchObject({ code: 'IfMatchRequired' });
    projects.readyRepositories.add(member.projectId);
    expect((await changeDraft(member, a, '"1"')).statusCode).toBe(200);
    const late = await changeDraft(member, a, '"1"', anEdit);
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'TicketNotDraft' });
  });

  it('says what is wrong with a criterion, a blocker or a missing field', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    for (const [body, status, code] of [
      [{ ...anEdit, acceptance_criteria: ['one\ntwo'] }, 422, 'InvalidAcceptanceCriteria'],
      [{ ...anEdit, blocker_ids: [a] }, 422, 'SelfDependency'],
      [{ ...anEdit, blocker_ids: ['not-an-id'] }, 400, 'InvalidId'],
      [{ ...anEdit, blocker_ids: [TicketId.generate(ids)] }, 404, 'TicketNotFound'],
    ] as const) {
      const refused = await changeDraft(member, a, '"1"', body);
      expect(refused.statusCode, code).toBe(status);
      expect(refused.json()).toMatchObject({ code });
    }
    // JSON leaves out what is undefined.
    const withoutLane = { ...anEdit, lane: undefined };
    expect((await changeDraft(member, a, '"1"', withoutLane)).statusCode).toBe(400);
    expect(tickets.tickets[0]).toMatchObject({ revision: 1 });
  });

  it('replays an edit under the same key without making it again', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    const first = await changeDraft(member, a, '"1"', anEdit, '"example-edit"');
    const again = await changeDraft(member, a, '"1"', anEdit, '"example-edit"');
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
  });
});

describe('POST /v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/ready', () => {
  it('marks the draft ready, with the event that starts it', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    projects.readyRepositories.add(member.projectId);
    const ready = await changeDraft(member, a, '"1"');
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({ status: 'ready', revision: 1 });
    expect(ready.headers['crewboard-event-seq']).toBe('3');
    expect(projects.events.get(member.orgId)?.at(-1)?.type).toBe('ticket.marked_ready');
  });

  it('refuses text the person has not seen, no If-Match, and a repository that is not ready', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    expect((await changeDraft(member, a, '"1"')).json()).toMatchObject({
      ...{ status: 409, code: 'RepositoryNotReady' },
    });
    projects.readyRepositories.add(member.projectId);
    await changeDraft(member, a, '"1"', anEdit);
    expect((await changeDraft(member, a, '"1"')).json()).toMatchObject({ code: 'TicketChanged' });
    expect((await changeDraft(member, a, undefined)).statusCode).toBe(428);
    expect(tickets.tickets[0]).toMatchObject({ status: 'Draft' });
  });
});

describe('PUT and DELETE /v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/labels/{label}', () => {
  function changeLabel(
    method: 'PUT' | 'DELETE',
    member: { orgId: string; projectId: string; cookie?: string },
    ticketId: string,
    label: string,
  ): Promise<LightMyRequestResponse> {
    keys += 1;
    return server.inject({
      method,
      url: `${ticketsUrl(member)}/${ticketId}/labels/${encodeURIComponent(label)}`,
      headers: {
        origin,
        ...(member.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${member.cookie}` }),
        'idempotency-key': `"example-key-${String(keys)}"`,
      },
    });
  }

  it('put a label on a ticket in any state and take it off, without If-Match', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    projects.readyRepositories.add(member.projectId);
    await changeDraft(member, a, '"1"');
    const added = await changeLabel('PUT', member, a, 'front/end 50%');
    expect(added.statusCode).toBe(200);
    expect(added.json()).toMatchObject({ status: 'ready', labels: ['front/end 50%'], revision: 1 });
    expect(added.headers['crewboard-event-seq']).toBe('4');
    const list = await read(ticketsUrl(member), member);
    expect(list.json()).toMatchObject({ items: [{ labels: ['front/end 50%'] }] });
    expect((await changeLabel('DELETE', member, a, 'Front/End 50%')).json()).toMatchObject({
      labels: [],
    });
  });

  it('refuse an invalid label with 422 and one too many with 409', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    expect((await changeLabel('PUT', member, a, '\u202ebug')).json()).toMatchObject({
      ...{ status: 422, code: 'InvalidLabel' },
    });
    for (let index = 0; index < maxLabelsPerTicket; index += 1) {
      await changeLabel('PUT', member, a, `label ${String(index)}`);
    }
    expect((await changeLabel('PUT', member, a, 'one more')).json()).toMatchObject({
      ...{ status: 409, code: 'LabelLimitReached' },
    });
  });

  it('take a label at its limit in the widest characters, percent-encoded', async () => {
    const member = await aMemberWithAProject();
    const [a = ''] = await someTickets(member, 1);
    const longest = '\u{1f41b}'.repeat(maxLabelLength);
    const added = await changeLabel('PUT', member, a, longest);
    expect(added.json()).toMatchObject({ labels: [longest] });
  });
});

describe('GET /v1/orgs/{org_id}/projects/{project_id}/tickets/{ticket_id}/events', () => {
  /** A member's new ticket, whose history holds events at the given seqs. */
  async function aTicketWithHistory(seqs: readonly number[]) {
    const member = await aMemberWithAProject();
    const created = await createTicket(member, member);
    const ticketId = TicketId.parse(created.json<{ id: string }>().id);
    if (!ticketId.ok) {
      throw new Error('Expected the ticket to be created.');
    }
    for (const seq of seqs) {
      history.entries.push({
        orgId: member.orgId,
        ticketId: ticketId.value,
        event: {
          id: EventId.generate(ids),
          seq,
          type: 'ticket.created',
          version: 1,
          occurredAt: '2027-01-15T08:00:00.000Z',
          actor: { kind: 'user', userId: member.userId },
          traceId,
          payload: { ticket_id: ticketId.value },
        },
      });
    }
    return { ...member, ticketId: ticketId.value };
  }

  function readHistory(
    path: { orgId: string; projectId: string; ticketId: string },
    caller: { cookie?: string },
    query = '',
  ): Promise<LightMyRequestResponse> {
    return server.inject({
      method: 'GET',
      url: `/v1/orgs/${path.orgId}/projects/${path.projectId}/tickets/${path.ticketId}/events${query}`,
      headers:
        caller.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${caller.cookie}` },
    });
  }

  it('answers the ticket’s events newest first, as the feed sends them, with the latest seq', async () => {
    const member = await aTicketWithHistory([2]);
    const response = await readHistory(member, member);

    expect(response.statusCode).toBe(200);
    expect(response.headers['crewboard-event-seq']).toBe('2');
    expect(response.json()).toStrictEqual({
      items: [
        {
          id: history.entries[0]?.event.id,
          org_id: member.orgId,
          seq: 2,
          type: 'ticket.created',
          version: 1,
          occurred_at: '2027-01-15T08:00:00.000Z',
          actor: { kind: 'user', user_id: member.userId },
          trace_id: traceId,
          payload: { ticket_id: member.ticketId },
        },
      ],
      next_cursor: null,
    });
    expect(tracer.spans.map((span) => span.name)).toContain('app.readTicketHistory');
  });

  it('marks an event of a newer release, which has no payload to show', async () => {
    const member = await aTicketWithHistory([2]);
    const [entry] = history.entries.splice(0);
    if (entry === undefined) {
      throw new Error('Expected an event.');
    }
    const newer = { ...entry.event, type: 'ticket.of_a_newer_release', version: 3 };
    history.entries.push({ ...entry, event: { ...newer, payload: {}, isUnknown: true } });

    const response = await readHistory(member, member);
    expect(response.json()).toMatchObject({
      items: [
        { type: 'ticket.of_a_newer_release', version: 3, is_known: false, payload: {}, seq: 2 },
      ],
    });
  });

  it('names the agent of a run by the run’s ID', async () => {
    const member = await aTicketWithHistory([2]);
    const runId = RunId.generate(ids);
    const [entry] = history.entries.splice(0);
    if (entry === undefined) {
      throw new Error('Expected an event.');
    }
    history.entries.push({ ...entry, event: { ...entry.event, actor: { kind: 'agent', runId } } });

    const response = await readHistory(member, member);
    expect(response.json<{ items: { actor: unknown }[] }>().items[0]?.actor).toEqual({
      kind: 'agent',
      run_id: runId,
    });
  });

  it('pages back in time with next_cursor, ending with null', async () => {
    const member = await aTicketWithHistory([1, 2, 3]);
    const seqsOf = (response: LightMyRequestResponse) =>
      response.json<{ items: { seq: number }[] }>().items.map((event) => event.seq);

    const first = await readHistory(member, member, '?limit=2');
    expect(seqsOf(first)).toEqual([3, 2]);
    const cursor = first.json<{ next_cursor: string }>().next_cursor;
    expect(cursor).toEqual(expect.any(String));

    const last = await readHistory(member, member, `?limit=2&cursor=${cursor}`);
    expect(seqsOf(last)).toEqual([1]);
    expect(last.json<{ next_cursor: unknown }>().next_cursor).toBeNull();
  });

  it('answers an empty page for a ticket with no events yet', async () => {
    const member = await aTicketWithHistory([]);
    const response = await readHistory(member, member);
    expect(response.json()).toStrictEqual({ items: [], next_cursor: null });
  });

  it('refuses an unknown ticket and an unknown project with 404', async () => {
    const member = await aTicketWithHistory([]);
    const noTicket = await readHistory({ ...member, ticketId: TicketId.generate(ids) }, member);
    expect(noTicket.statusCode).toBe(404);
    expect(noTicket.json()).toMatchObject({ code: 'TicketNotFound' });
    const noProject = await readHistory({ ...member, projectId: ProjectId.generate(ids) }, member);
    expect(noProject.statusCode).toBe(404);
    expect(noProject.json()).toMatchObject({ code: 'ProjectNotFound' });
  });

  it.each([
    ['a cursor no page returned', '?cursor=bm90LWEtY3Vyc29y'],
    ['a limit of 0', '?limit=0'],
    ['a limit above 100', '?limit=101'],
  ])('refuses %s with 400', async (_case, query) => {
    const member = await aTicketWithHistory([1]);
    const response = await readHistory(member, member, query);
    expect(response.statusCode).toBe(400);
  });

  it('refuses a ticket ID that is not one with 400', async () => {
    const member = await aTicketWithHistory([]);
    const response = await readHistory({ ...member, ticketId: 'not-a-ticket' }, member);
    expect(response.statusCode).toBe(400);
  });

  it('refuses a caller who is not signed in with 401', async () => {
    const member = await aTicketWithHistory([1]);
    const response = await readHistory(member, {});
    expect(response.statusCode).toBe(401);
  });
});
