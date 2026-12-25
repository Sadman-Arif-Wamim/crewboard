import {
  createInMemoryIdentityStore,
  createInMemoryProjectReader,
  createInMemoryProjectStore,
  createRecordingTracer,
  type InMemoryIdentityStore,
  type InMemoryProjectStore,
  type RecordingTracer,
} from '@crewboard/app/testing';
import { parseOrganizationName, startSession } from '@crewboard/domain';
import { OrgId, PasskeyId, UserId } from '@crewboard/kernel';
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
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(42);
const ids = createSeededIdGenerator(clock, random);
const origin = 'http://localhost:5173';
const traceId = '0af7651916cd43dd8448eb211c80319c';

let server: FastifyInstance;
let identities: InMemoryIdentityStore;
let projects: InMemoryProjectStore;
let tracer: RecordingTracer;

beforeEach(async () => {
  identities = createInMemoryIdentityStore();
  projects = createInMemoryProjectStore();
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
      tickets: unavailableTicketDeps(),
    },
  );
});

afterEach(async () => {
  await server.close();
});

/** A person signed in to a new organization they are a member of. */
function aMember(orgId: OrgId = OrgId.generate(ids)) {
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
  return { orgId, userId, cookie: Buffer.from(started.token).toString('base64url') };
}

let keys = 0;

function createProject(
  orgId: string,
  caller: { cookie: string; key?: string; orgHeader?: string },
  payload: Record<string, unknown> = { name: 'Example Project', key: 'crew' },
): Promise<LightMyRequestResponse> {
  keys += 1;
  return server.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/projects`,
    headers: {
      origin,
      cookie: `${sessionCookieName}=${caller.cookie}`,
      'idempotency-key': caller.key ?? `"example-key-${String(keys)}"`,
      ...(caller.orgHeader === undefined ? {} : { 'crewboard-org-id': caller.orgHeader }),
    },
    payload,
  });
}

describe('POST /v1/orgs/{org_id}/projects', () => {
  it('creates the project, with its Location and the seq of its event', async () => {
    const member = aMember();
    const response = await createProject(member.orgId, member);

    expect(response.statusCode).toBe(201);
    const project = projects.projects[0];
    expect(response.json()).toEqual({
      id: project?.id,
      key: 'CREW',
      name: 'Example Project',
      seed: null,
      created_at: '2027-01-15T08:00:00.000Z',
      repository_status: 'setting_up',
      import: null,
    });
    expect(response.headers['location']).toBe(
      `/v1/orgs/${member.orgId}/projects/${String(project?.id)}`,
    );
    expect(response.headers['crewboard-event-seq']).toBe('1');
    expect(projects.events.get(member.orgId)).toEqual([
      { type: 'ProjectCreated', seq: 1, traceId },
    ]);
    expect(tracer.spans.map((span) => span.name)).toContain('app.createProject');
  });

  it('creates a project that starts from a named seed', async () => {
    const member = aMember();
    const response = await createProject(member.orgId, member, {
      name: 'Example Project',
      key: 'crew',
      seed: 'node-starter',
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ seed: 'node-starter' });
    expect(projects.projects[0]?.startingPoint).toEqual({ kind: 'seed', seed: 'node-starter' });
  });

  it('replays the same response, headers included, for a repeated key', async () => {
    const member = aMember();
    const first = await createProject(member.orgId, { ...member, key: '"example-repeat"' });
    const again = await createProject(member.orgId, { ...member, key: '"example-repeat"' });

    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(again.headers['location']).toBe(first.headers['location']);
    expect(again.headers['crewboard-event-seq']).toBe('1');
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(projects.projects).toHaveLength(1);
  });

  it('refuses a key the organization already uses', async () => {
    const member = aMember();
    await createProject(member.orgId, member);
    const response = await createProject(member.orgId, member, {
      name: 'Another Project',
      key: 'CREW',
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'ProjectKeyTaken' });
    expect(response.headers['crewboard-event-seq']).toBeUndefined();
  });

  it.each([
    ['key', { name: 'Example Project', key: '1-crew' }, 'InvalidProjectKey'],
    ['name', { name: '  ', key: 'CREW' }, 'InvalidName'],
    ['seed', { name: 'Example Project', key: 'CREW', seed: 'rails-starter' }, 'UnknownSeed'],
  ])('refuses an invalid %s', async (_case, payload, code) => {
    const member = aMember();
    const response = await createProject(member.orgId, member, payload);
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code });
    expect(projects.projects).toEqual([]);
  });

  it('refuses a person who is not a member of the organization in the path', async () => {
    const member = aMember();
    const other = aMember();
    const response = await createProject(other.orgId, member);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'NotAMember' });
    expect(projects.projects).toEqual([]);
  });

  it('accepts a Crewboard-Org-Id header naming the same organization as the path', async () => {
    const member = aMember();
    const response = await createProject(member.orgId, { ...member, orgHeader: member.orgId });
    expect(response.statusCode).toBe(201);
  });

  it('refuses a Crewboard-Org-Id header naming another organization than the path', async () => {
    const member = aMember();
    const other = aMember();
    // The person belongs to both, so only the mismatch can refuse it.
    const name = parseOrganizationName('Other Org');
    if (!name.ok) {
      throw new Error('Expected a valid organization name.');
    }
    identities.addMembership(other.orgId, name.value, member.userId, 'member');

    const response = await createProject(member.orgId, { ...member, orgHeader: other.orgId });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'OrganizationMismatch' });
    expect(projects.projects).toEqual([]);
  });

  it('refuses a path that does not name an organization by its ID', async () => {
    const member = aMember();
    const response = await createProject('not-an-id', member);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'OrganizationRequired' });
  });

  it('refuses a request without a session', async () => {
    const member = aMember();
    const response = await server.inject({
      method: 'POST',
      url: `/v1/orgs/${member.orgId}/projects`,
      headers: { origin, 'idempotency-key': '"example-no-session"' },
      payload: { name: 'Example Project', key: 'CREW' },
    });
    expect(response.statusCode).toBe(401);
  });
});

function listProjects(
  orgId: string,
  caller: { cookie?: string; orgHeader?: string },
  query = '',
): Promise<LightMyRequestResponse> {
  return server.inject({
    method: 'GET',
    url: `/v1/orgs/${orgId}/projects${query}`,
    headers: {
      ...(caller.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${caller.cookie}` }),
      ...(caller.orgHeader === undefined ? {} : { 'crewboard-org-id': caller.orgHeader }),
    },
  });
}

/** Creates `count` projects through the API, returning their IDs in id order. */
async function someProjects(member: { orgId: OrgId; cookie: string }, count: number) {
  for (let index = 0; index < count; index += 1) {
    const created = await createProject(member.orgId, member, {
      name: `Example Project ${String(index)}`,
      key: `P${String(index)}`,
    });
    expect(created.statusCode).toBe(201);
  }
  return projects.projects
    .filter((project) => project.orgId === member.orgId)
    .map((project) => project.id)
    .toSorted();
}

interface Page {
  readonly items: readonly { readonly id: string }[];
  readonly next_cursor: string | null;
}

describe('GET /v1/orgs/{org_id}/projects', () => {
  it('returns a page of projects, the next cursor and the organization’s event seq', async () => {
    const member = aMember();
    const projectIds = await someProjects(member, 3);
    const response = await listProjects(member.orgId, member, '?limit=2');

    expect(response.statusCode).toBe(200);
    const page = response.json<Page>();
    expect(page.items.map((item) => item.id)).toEqual(projectIds.slice(0, 2));
    const first = projects.projects.find((project) => project.id === projectIds[0]);
    expect(page.items[0]).toEqual({
      id: first?.id,
      key: first?.key,
      name: first?.name,
      seed: null,
      created_at: '2027-01-15T08:00:00.000Z',
      repository_status: 'setting_up',
      import: null,
    });
    expect(typeof page.next_cursor).toBe('string');
    expect(response.headers['crewboard-event-seq']).toBe('3');
    expect(tracer.spans.map((span) => span.name)).toContain('app.listProjects');
  });

  it('says which projects are still setting up their repository and which are ready', async () => {
    const member = aMember();
    const [ready, settingUp] = await someProjects(member, 2);
    for (const project of projects.projects.filter((stored) => stored.id === ready)) {
      projects.readyRepositories.add(project.id);
    }
    const response = await listProjects(member.orgId, member, '');
    expect(response.json<{ items: { id: string; repository_status: string }[] }>().items).toEqual([
      expect.objectContaining({ id: ready, repository_status: 'ready' }),
      expect.objectContaining({ id: settingUp, repository_status: 'setting_up' }),
    ]);
  });

  it('follows the cursors to every project exactly once, ending with a null cursor', async () => {
    const member = aMember();
    const projectIds = await someProjects(member, 5);
    const seen: string[] = [];
    let query = '?limit=2';
    for (let pages = 1; ; pages += 1) {
      const page = (await listProjects(member.orgId, member, query)).json<Page>();
      seen.push(...page.items.map((item) => item.id));
      if (page.next_cursor === null) {
        expect(pages).toBe(3);
        break;
      }
      query = `?limit=2&cursor=${page.next_cursor}`;
    }
    expect(seen).toEqual(projectIds);
  });

  it('returns 50 projects when no limit is given', async () => {
    const member = aMember();
    await someProjects(member, 51);
    const page = (await listProjects(member.orgId, member)).json<Page>();
    expect(page.items).toHaveLength(50);
    expect(page.next_cursor).not.toBeNull();
  });

  it('returns an empty last page, at seq 0, for an organization with no projects', async () => {
    const member = aMember();
    const response = await listProjects(member.orgId, member);
    expect(response.json()).toEqual({ items: [], next_cursor: null });
    expect(response.headers['crewboard-event-seq']).toBe('0');
  });

  it('shows only the organization’s own projects', async () => {
    const member = aMember();
    const other = aMember();
    await someProjects(other, 2);
    const own = await someProjects(member, 1);
    const page = (await listProjects(member.orgId, member)).json<Page>();
    expect(page.items.map((item) => item.id)).toEqual(own);
  });

  it.each(['0', '101', '1.5', 'many'])('refuses a limit of %s', async (limit) => {
    const member = aMember();
    const response = await listProjects(member.orgId, member, `?limit=${limit}`);
    expect(response.statusCode).toBe(400);
    expect(tracer.spans.map((span) => span.name)).not.toContain('app.listProjects');
  });

  it('accepts a limit of 100', async () => {
    const member = aMember();
    const response = await listProjects(member.orgId, member, '?limit=100');
    expect(response.statusCode).toBe(200);
  });

  it.each([
    ['not base64url', '!!!'],
    [
      'without the version',
      Buffer.from('01936d8a-0000-7000-8000-000000000001').toString('base64url'),
    ],
    ['not naming a project ID', Buffer.from('v1:example').toString('base64url')],
  ])('refuses a cursor %s', async (_case, cursor) => {
    const member = aMember();
    const response = await listProjects(member.orgId, member, `?cursor=${cursor}`);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidCursor' });
  });

  it('refuses a person who is not a member of the organization in the path', async () => {
    const member = aMember();
    const other = aMember();
    await someProjects(other, 1);
    const response = await listProjects(other.orgId, member);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'NotAMember' });
    expect(response.headers['crewboard-event-seq']).toBeUndefined();
  });

  it('refuses a Crewboard-Org-Id header naming another organization than the path', async () => {
    const member = aMember();
    const other = aMember();
    const response = await listProjects(member.orgId, { ...member, orgHeader: other.orgId });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'OrganizationMismatch' });
  });

  it('refuses a request without a session', async () => {
    const member = aMember();
    const response = await listProjects(member.orgId, {});
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'Unauthenticated' });
  });
});

describe('GET /v1/seeds', () => {
  it('lists every seed with its title and description, for any signed-in person', async () => {
    const member = aMember();
    const response = await server.inject({
      method: 'GET',
      url: '/v1/seeds',
      headers: { cookie: `${sessionCookieName}=${member.cookie}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        {
          name: 'node-starter',
          title: 'Node.js starter',
          description: 'A small Node.js project with tests and no dependencies.',
        },
      ],
    });
  });

  it('refuses a caller who is not signed in with 401 Unauthenticated', async () => {
    const response = await server.inject({ method: 'GET', url: '/v1/seeds' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'Unauthenticated' });
  });
});
