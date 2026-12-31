import {
  createInMemoryIdentityStore,
  createInMemoryRunners,
  createRecordingTracer,
  type InMemoryIdentityStore,
  type InMemoryRunners,
  exampleTicketKey,
} from '@crewboard/app/testing';
import { parseOrganizationName, startSession } from '@crewboard/domain';
import {
  OrgId,
  PasskeyId,
  ProjectId,
  RunnerId,
  StageJobId,
  TicketId,
  UserId,
} from '@crewboard/kernel';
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
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';
import { createRateLimiter } from '../http/rate-limit.ts';
import { buildServer } from '../server.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(42);
const ids = createSeededIdGenerator(clock, random);
const origin = 'http://localhost:5173';
const traceId = '0af7651916cd43dd8448eb211c80319c';

let server: FastifyInstance;
let identities: InMemoryIdentityStore;
let runners: InMemoryRunners;
let orgId: OrgId;
/** When the test started: the clock is shared, and earlier tests move it on. */
let start: number;

function at(offsetMs: number): string {
  return new Date(start + offsetMs).toISOString();
}

beforeEach(async () => {
  start = clock.nowEpochMs();
  identities = createInMemoryIdentityStore();
  runners = createInMemoryRunners();
  orgId = OrgId.generate(ids);
  runners.addOrganization(orgId);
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
        traceId: () => traceId,
        tracer: createRecordingTracer(),
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: {
        registry: runners.registry,
        runnerStoreIn: (transaction) => runners.storeFor(transaction.orgId),
        codes: runners.codes,
        pairingLimiter: createRateLimiter({ clock, limit: 3, windowMs: 600_000, maxClients: 10 }),
      },
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
});

afterEach(async () => {
  await server.close();
});

/** A person signed in to the organization, an admin unless told otherwise. */
function aMember(role: 'admin' | 'member' = 'admin') {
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
  identities.addMembership(orgId, name.value, userId, role);
  return {
    userId,
    cookie: `${sessionCookieName}=${Buffer.from(started.token).toString('base64url')}`,
  };
}

function askToPair(
  name = 'build-box',
  remoteAddress = '192.0.2.10',
  org: string = orgId,
  engines?: readonly string[],
): Promise<LightMyRequestResponse> {
  return server.inject({
    method: 'POST',
    url: `/v1/orgs/${org}/runner-pairings`,
    remoteAddress,
    payload: { name, ...(engines === undefined ? {} : { engines }) },
  });
}

interface Pairing {
  readonly pairing_id: string;
  readonly code: string;
  readonly poll_secret: string;
}

async function aPairing(): Promise<Pairing> {
  const response = await askToPair();
  expect(response.statusCode).toBe(201);
  return response.json<Pairing>();
}

let keys = 0;

function approve(pairing: Pairing, cookie: string | undefined, code = pairing.code) {
  keys += 1;
  return server.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/runner-pairings/${pairing.pairing_id}/approve`,
    headers: {
      origin,
      'idempotency-key': `"example-key-${String(keys)}"`,
      ...(cookie === undefined ? {} : { cookie }),
    },
    payload: { code },
  });
}

function claim(pairing: Pairing, pollSecret = pairing.poll_secret) {
  return server.inject({
    method: 'POST',
    url: `/v1/orgs/${orgId}/runner-pairings/${pairing.pairing_id}/claim`,
    headers: { authorization: `Bearer ${pollSecret}` },
  });
}

/** A runner paired from start to finish; answers its ID and credential. */
async function aPairedRunner() {
  const member = aMember();
  const pairing = await aPairing();
  expect((await approve(pairing, member.cookie)).statusCode).toBe(200);
  const claimed = await claim(pairing);
  expect(claimed.statusCode).toBe(200);
  return { member, ...claimed.json<{ runner_id: string; credential: string }>() };
}

describe('POST /v1/orgs/{org_id}/runner-pairings', () => {
  it('answers a code, a poll secret and when it expires, never to be cached', async () => {
    const response = await askToPair();
    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      pairing_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      code: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/) as unknown,
      poll_secret: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as unknown,
      expires_at: at(600_000),
      poll_interval_seconds: 5,
    });
  });

  it('needs no Origin and no credential', async () => {
    const response = await askToPair();
    expect(response.statusCode).toBe(201);
  });

  it('refuses a name with control characters, and an unknown organization', async () => {
    expect((await askToPair('build\u0000box')).json()).toMatchObject({
      status: 422,
      code: 'InvalidRunnerName',
    });
    expect((await askToPair('build-box', '192.0.2.11', OrgId.generate(ids))).json()).toMatchObject({
      status: 404,
      code: 'OrganizationNotFound',
    });
    expect((await askToPair('build-box', '192.0.2.12', 'not-an-id')).json()).toMatchObject({
      status: 404,
      code: 'OrganizationNotFound',
    });
  });

  it('refuses the name of an engine that is not one', async () => {
    const response = await askToPair('build-box', '192.0.2.10', orgId, ['Not An Engine']);
    expect(response.json()).toMatchObject({ status: 422, code: 'InvalidEngineName' });
  });

  it('limits each client, apart from the others', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await askToPair()).statusCode).toBe(201);
    }
    const refused = await askToPair();
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: 'TooManyPairingRequests' });
    expect((await askToPair('build-box', '192.0.2.99')).statusCode).toBe(201);
  });
});

describe('GET /v1/orgs/{org_id}/runner-pairings', () => {
  it('lists waiting requests for a member, without their codes', async () => {
    const member = aMember();
    const pairing = await aPairing();
    const response = await server.inject({
      method: 'GET',
      url: `/v1/orgs/${orgId}/runner-pairings`,
      headers: { cookie: member.cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        {
          id: pairing.pairing_id,
          name: 'build-box',
          requested_at: at(0),
          expires_at: at(600_000),
        },
      ],
    });
    expect(response.body).not.toContain(pairing.code.replace('-', ''));
  });

  it('needs a session', async () => {
    const response = await server.inject({
      method: 'GET',
      url: `/v1/orgs/${orgId}/runner-pairings`,
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('POST /v1/orgs/{org_id}/runner-pairings/{pairing_id}/approve', () => {
  it('approves with the code typed loosely', async () => {
    const member = aMember();
    const pairing = await aPairing();
    const response = await approve(pairing, member.cookie, pairing.code.toLowerCase());
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: pairing.pairing_id,
      name: 'build-box',
      approved_at: at(0),
    });
  });

  it('refuses a wrong code with the tries left, then locks the request', async () => {
    const member = aMember();
    const pairing = await aPairing();
    for (let left = 4; left >= 0; left -= 1) {
      expect((await approve(pairing, member.cookie, 'AAAA-AAAA')).json()).toMatchObject({
        status: 422,
        code: 'PairingCodeMismatch',
        attemptsLeft: left,
      });
    }
    expect((await approve(pairing, member.cookie)).json()).toMatchObject({
      status: 409,
      code: 'PairingLocked',
    });
  });

  it('accepts only a person’s session: no session, or a runner credential, is refused', async () => {
    const pairing = await aPairing();
    expect((await approve(pairing, undefined)).statusCode).toBe(401);
    const { credential } = await aPairedRunner();
    const asRunner = await server.inject({
      method: 'POST',
      url: `/v1/orgs/${orgId}/runner-pairings/${pairing.pairing_id}/approve`,
      headers: { 'idempotency-key': '"example-key-runner"', authorization: `Bearer ${credential}` },
      payload: { code: pairing.code },
    });
    expect(asRunner.statusCode).toBe(401);
  });

  it('refuses a member who is not an admin, and leaves the request waiting', async () => {
    const pairing = await aPairing();
    const refused = await approve(pairing, aMember('member').cookie);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'AdminRequired' });
    expect((await approve(pairing, aMember().cookie)).statusCode).toBe(200);
  });

  it('refuses an approved request, and an unknown or malformed ID', async () => {
    const member = aMember();
    const pairing = await aPairing();
    await approve(pairing, member.cookie);
    expect((await approve(pairing, member.cookie)).json()).toMatchObject({
      status: 409,
      code: 'PairingAlreadyApproved',
    });
    expect(
      (await approve({ ...pairing, pairing_id: 'not-an-id' }, member.cookie)).json(),
    ).toMatchObject({ status: 404, code: 'PairingNotFound' });
  });

  it('refuses once the request expires', async () => {
    const member = aMember();
    const pairing = await aPairing();
    clock.advanceMs(600_000);
    expect((await approve(pairing, member.cookie)).json()).toMatchObject({
      status: 410,
      code: 'PairingExpired',
    });
  });
});

describe('POST /v1/orgs/{org_id}/runner-pairings/{pairing_id}/claim', () => {
  it('answers 202 until approved, then the credential once, never to be cached', async () => {
    const member = aMember();
    const pairing = await aPairing();
    const waiting = await claim(pairing);
    expect(waiting.statusCode).toBe(202);
    expect(waiting.json()).toEqual({ status: 'waiting' });
    await approve(pairing, member.cookie);
    const claimed = await claim(pairing);
    expect(claimed.statusCode).toBe(200);
    expect(claimed.headers['cache-control']).toBe('no-store');
    expect(claimed.headers['crewboard-event-seq']).toBe('1');
    expect(claimed.json()).toEqual({
      runner_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      credential: expect.stringMatching(/^crewboard_runner_[A-Za-z0-9_-]{43}$/) as unknown,
    });
    expect((await claim(pairing)).json()).toMatchObject({
      status: 409,
      code: 'PairingAlreadyClaimed',
    });
  });

  it('answers a missing or wrong poll secret as if the request did not exist', async () => {
    const pairing = await aPairing();
    expect((await claim(pairing, 'A'.repeat(43))).json()).toMatchObject({
      status: 404,
      code: 'PairingNotFound',
    });
    const without = await server.inject({
      method: 'POST',
      url: `/v1/orgs/${orgId}/runner-pairings/${pairing.pairing_id}/claim`,
    });
    expect(without.json()).toMatchObject({ status: 404, code: 'PairingNotFound' });
  });
});

describe('runners', () => {
  it('lists paired runners with their status, and revokes one', async () => {
    const { member, runner_id: runnerId, credential } = await aPairedRunner();
    const list = () =>
      server.inject({
        method: 'GET',
        url: `/v1/orgs/${orgId}/runners`,
        headers: { cookie: member.cookie },
      });
    expect((await list()).json()).toEqual({
      items: [
        {
          id: runnerId,
          name: 'build-box',
          status: 'idle',
          current_job: null,
          ...{ engines: ['sim'], downloads_dependencies: null, problem: null },
          last_seen_at: at(0),
          paired_at: at(0),
          approved_by: member.userId,
        },
      ],
      next_cursor: null,
    });
    const job = {
      jobId: StageJobId.generate(ids),
      projectId: ProjectId.generate(ids),
      ticketId: TicketId.generate(ids),
      ticketKey: exampleTicketKey(),
      ticketTitle: 'Add a health endpoint',
      stage: 'build',
      leaseExpiresAtEpochMs: clock.nowEpochMs() + 30_000,
    };
    const holder = RunnerId.parse(runnerId);
    if (!holder.ok) {
      throw new Error('Expected a runner ID.');
    }
    runners.setCurrentJob(holder.value, job);
    expect((await list()).json()).toMatchObject({
      items: [
        {
          status: 'working',
          current_job: {
            id: job.jobId,
            project_id: job.projectId,
            ticket_id: job.ticketId,
            ticket_key: 'EXAMPLE-1',
            ticket_title: 'Add a health endpoint',
            stage: 'build',
            lease_expires_at: at(30_000),
          },
        },
      ],
    });
    runners.setCurrentJob(holder.value, undefined);
    clock.advanceMs(120_000);
    expect((await list()).json()).toMatchObject({
      items: [{ status: 'offline', current_job: null }],
    });

    const revoked = await server.inject({
      method: 'DELETE',
      url: `/v1/orgs/${orgId}/runners/${runnerId}`,
      headers: { origin, cookie: member.cookie, 'idempotency-key': '"example-key-revoke"' },
    });
    expect(revoked.statusCode).toBe(204);
    expect(revoked.headers['crewboard-event-seq']).toBe('2');
    expect((await list()).json()).toEqual({ items: [], next_cursor: null });
    const me = await server.inject({
      method: 'GET',
      url: `/v1/orgs/${orgId}/runners/me`,
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(me.statusCode).toBe(401);
  });

  it('refuses to let a member who is not an admin revoke', async () => {
    const { runner_id: runnerId } = await aPairedRunner();
    const refused = await server.inject({
      method: 'DELETE',
      url: `/v1/orgs/${orgId}/runners/${runnerId}`,
      headers: { origin, cookie: aMember('member').cookie, 'idempotency-key': '"example-revoke"' },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'AdminRequired' });
  });

  it('refuses to revoke a runner the organization does not have', async () => {
    const member = aMember();
    const revoked = await server.inject({
      method: 'DELETE',
      url: `/v1/orgs/${orgId}/runners/not-an-id`,
      headers: { origin, cookie: member.cookie, 'idempotency-key': '"example-key-missing"' },
    });
    expect(revoked.json()).toMatchObject({ status: 404, code: 'RunnerNotFound' });
  });
});

describe('GET /v1/orgs/{org_id}/runners/me', () => {
  it('knows the runner by its credential, and records that it was seen', async () => {
    const { member, runner_id: runnerId, credential } = await aPairedRunner();
    clock.advanceMs(60_000);
    const me = await server.inject({
      method: 'GET',
      url: `/v1/orgs/${orgId}/runners/me`,
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(me.json()).toEqual({ id: runnerId, name: 'build-box' });
    const listed = await server.inject({
      method: 'GET',
      url: `/v1/orgs/${orgId}/runners`,
      headers: { cookie: member.cookie },
    });
    expect(listed.json()).toMatchObject({
      items: [{ last_seen_at: at(60_000) }],
    });
  });

  it('gives every bad credential one answer, and ignores a session cookie', async () => {
    const { member, credential } = await aPairedRunner();
    const asking = (headers: Record<string, string>, org: string = orgId) =>
      server.inject({ method: 'GET', url: `/v1/orgs/${org}/runners/me`, headers });
    const answers = [
      await asking({}),
      await asking({ cookie: member.cookie }),
      await asking({ authorization: `Bearer crewboard_runner_${'A'.repeat(43)}` }),
      await asking({ authorization: credential }),
      await asking({ authorization: `Bearer ${credential}` }, OrgId.generate(ids)),
      await asking({ authorization: `Bearer ${credential}` }, 'not-an-id'),
    ];
    for (const answer of answers) {
      expect(answer.statusCode).toBe(401);
      expect(answer.json()).toMatchObject({ code: 'RunnerUnauthenticated' });
    }
  });
});
