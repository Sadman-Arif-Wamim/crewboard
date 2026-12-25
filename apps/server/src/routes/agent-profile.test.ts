// Reading and editing the agent profile over an in-memory store: who may, and what an edit must
// carry. The Postgres store has tests of its own.
import {
  createInMemoryAgentProfiles,
  createInMemoryIdentityStore,
  createRecordingTracer,
  type InMemoryAgentProfiles,
} from '@crewboard/app/testing';
import { parseOrganizationName, startSession } from '@crewboard/domain';
import { OrgId, PasskeyId, UserId } from '@crewboard/kernel';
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
const random = createSeededRandom(43);
const ids = createSeededIdGenerator(clock, random);
const orgId = OrgId.generate(ids);
const url = `/v1/orgs/${orgId}/agent-profile`;

let identities: ReturnType<typeof createInMemoryIdentityStore>;
let profiles: InMemoryAgentProfiles;
let server: FastifyInstance;
let keys = 0;

beforeEach(async () => {
  identities = createInMemoryIdentityStore();
  profiles = createInMemoryAgentProfiles();
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        clock,
        ids,
        random,
        identityStore: identities,
        idempotentWrites: inMemoryIdempotentWrites(),
        tracer: createRecordingTracer(),
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: {
        ...unavailableStageJobDeps(),
        agentProfiles: {
          reader: profiles.reader,
          storeIn: (transaction) => profiles.storeFor(transaction.orgId),
        },
      },
      tickets: unavailableTicketDeps(),
    },
  );
});

afterEach(async () => {
  await server.close();
});

/** The session cookie of a new person in the organization, or in another one. */
function signedIn(role: 'admin' | 'member', memberOf: OrgId = orgId): string {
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
    throw new Error(name.error.message);
  }
  identities.addMembership(memberOf, name.value, userId, role);
  return `${sessionCookieName}=${Buffer.from(started.token).toString('base64url')}`;
}

const read = (cookie: string) => server.inject({ url, headers: { cookie } });

const usual = { time_minutes: 60, steps: 300, output_mib: 64 };
const defaultLimits = {
  planner: { time_minutes: 30, steps: 200, output_mib: 64 },
  builder: usual,
  qa: usual,
};
const edited = { planner: ['sim'], builder: ['alt-sim', 'sim'], qa: ['sim'] };

function edit(cookie: string, ifMatch: string | undefined, payload: object = edited) {
  keys += 1;
  return server.inject({
    method: 'PUT',
    url,
    headers: {
      cookie,
      origin: 'http://localhost:5173',
      'idempotency-key': `example-key-${String(keys)}`,
      ...(ifMatch === undefined ? {} : { 'if-match': ifMatch }),
    },
    payload,
  });
}

describe('GET /v1/orgs/{org_id}/agent-profile', () => {
  it('shows a member the default, the simulated agent in every role', async () => {
    const response = await read(signedIn('member'));
    expect(response.statusCode).toBe(200);
    expect(response.headers['etag']).toBe('"0"');
    expect(response.json()).toEqual({
      revision: 0,
      planner: ['sim'],
      builder: ['sim'],
      qa: ['sim'],
      limits: defaultLimits,
    });
  });

  it('refuses a visitor who is not signed in, and a person of another organization', async () => {
    expect((await server.inject({ url })).statusCode).toBe(401);
    expect((await read(signedIn('admin', OrgId.generate(ids)))).statusCode).toBe(403);
  });
});

describe('PUT /v1/orgs/{org_id}/agent-profile', () => {
  it('lets an admin replace the engines, and answers the new revision', async () => {
    const admin = signedIn('admin');
    const response = await edit(admin, '"0"');
    expect(response.statusCode).toBe(200);
    expect(response.headers['crewboard-event-seq']).toBe('1');
    expect(response.json()).toEqual({ revision: 1, ...edited, limits: defaultLimits });
    const now = await read(admin);
    expect(now.headers['etag']).toBe('"1"');
    expect(now.json()).toEqual({ revision: 1, ...edited, limits: defaultLimits });
  });

  it('sets a run’s limits, which an edit without them keeps', async () => {
    const admin = signedIn('admin');
    const limits = { ...defaultLimits, builder: { time_minutes: 20, steps: 50, output_mib: 8 } };
    expect((await edit(admin, '"0"', { ...edited, limits })).json()).toMatchObject({ limits });
    expect((await edit(admin, '"1"')).json()).toMatchObject({ revision: 2, limits });
  });

  it('refuses a member, changing nothing', async () => {
    const member = signedIn('member');
    expect((await edit(member, '"0"')).json()).toMatchObject({
      status: 403,
      code: 'AdminRequired',
    });
    expect((await read(member)).json()).toMatchObject({ revision: 0 });
  });

  it('refuses an edit without the revision it was made from, or with an older one', async () => {
    const admin = signedIn('admin');
    expect((await edit(admin, undefined)).json()).toMatchObject({
      status: 428,
      code: 'IfMatchRequired',
    });
    await edit(admin, '"0"');
    for (const stale of ['"0"', '"2"', '*', 'W/"1"']) {
      expect((await edit(admin, stale)).json(), stale).toMatchObject({
        status: 412,
        code: 'AgentProfileChanged',
      });
    }
    expect(profiles.events).toHaveLength(1);
  });

  it.each([
    ['a role without an engine', { ...edited, qa: [] }, 'InvalidAgentProfile'],
    ['an engine twice in a role', { ...edited, qa: ['sim', 'sim'] }, 'InvalidAgentProfile'],
    ['a command for a name', { ...edited, qa: ['/usr/bin/agent -x'] }, 'InvalidEngineName'],
  ])('refuses %s', async (_what, body, code) => {
    expect((await edit(signedIn('admin'), '"0"', body)).json()).toMatchObject({
      status: 422,
      code,
    });
    expect(profiles.events).toEqual([]);
  });
});
