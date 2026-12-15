import { createProject } from '@crewboard/app';
import {
  createInMemoryIdentityStore,
  createInMemoryProjectReader,
  createInMemoryProjectStore,
  createInMemoryTickets,
  createRecordingTracer,
  type InMemoryIdentityStore,
  type InMemoryProjectStore,
  type InMemoryTickets,
  type RecordingTracer,
} from '@crewboard/app/testing';
import { parseOrganizationName, startSession } from '@crewboard/domain';
import { OrgId, PasskeyId, ProjectId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import { unavailableAuthDeps, unavailableFeedDeps } from '../auth/unavailable.ts';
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
let tracer: RecordingTracer;

beforeEach(async () => {
  identities = createInMemoryIdentityStore();
  projects = createInMemoryProjectStore();
  tickets = createInMemoryTickets(projects);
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
        projectStoreIn: () => projects,
        projectReader: createInMemoryProjectReader(projects),
      },
      tickets: { ticketStoreIn: (transaction) => tickets.storeIn(transaction.orgId) },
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
      project_id: member.projectId,
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200.',
      lane: 'backend',
      created_at: '2027-01-15T08:00:00.000Z',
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
