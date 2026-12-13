import {
  createInMemoryIdentityStore,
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
import { unavailableAuthDeps, unavailableFeedDeps } from '../auth/unavailable.ts';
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
      projects: { projectStoreIn: () => projects },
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
      created_at: '2027-01-15T08:00:00.000Z',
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
