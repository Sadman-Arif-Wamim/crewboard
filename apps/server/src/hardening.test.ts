// The server's security headers, session cookie and rate limits (ADR 0041), against the whole
// server with in-memory storage.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInMemoryIdentityStore,
  createRecordingTracer,
  type InMemoryIdentityStore,
} from '@crewboard/app/testing';
import { parseOrganizationName, startSession } from '@crewboard/domain';
import { OrgId, PasskeyId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
  type ManualClock,
} from '@crewboard/kernel/testing';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sessionCookieName } from './auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from './auth/unavailable.ts';
import { createRateLimiter } from './http/rate-limit.ts';
import { buildServer } from './server.ts';
import { aSoftwareAuthenticator, testOrigin } from './test-support/software-authenticator.ts';
import { inMemoryIdempotentWrites } from './test-support/writes.ts';

let webRoot: string;
const servers: FastifyInstance[] = [];

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), 'crewboard-web-'));
  await writeFile(join(webRoot, 'index.html'), '<!doctype html><title>Board</title>');
});

afterAll(async () => {
  await rm(webRoot, { recursive: true, force: true });
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

interface Setup {
  readonly origins?: readonly string[];
  readonly trustedProxies?: readonly string[];
  /** Requests each limiter allows a minute. */
  readonly limit?: number;
}

async function aServer(setup: Setup = {}) {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(41);
  const ids = createSeededIdGenerator(clock, random);
  const identities = createInMemoryIdentityStore();
  const limiter = () =>
    createRateLimiter({ clock, limit: setup.limit ?? 100, windowMs: 60_000, maxClients: 10 });
  const server = await buildServer(
    {
      logLevel: 'silent',
      requestTimeoutMs: 10_000,
      webRoot,
      trustedProxies: setup.trustedProxies ?? [],
    },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        webAuthn: {
          rpId: 'localhost',
          rpName: 'crewboard',
          allowedOrigins: setup.origins ?? [testOrigin],
        },
        clock,
        random,
        ids,
        identityStore: identities,
        idempotentWrites: inMemoryIdempotentWrites(),
        tracer: createRecordingTracer(),
        ceremonyLimiter: limiter(),
        inviteLimiter: limiter(),
        sessionLimiter: limiter(),
      },
      feed: {
        ...unavailableFeedDeps(),
        events: { read: () => Promise.resolve([]), lastSeq: () => Promise.resolve(0) },
      },
      projects: unavailableProjectDeps(),
      runners: { ...unavailableRunnerDeps(), pairingLimiter: limiter() },
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
  servers.push(server);
  return { server, clock, identities, random, ids };
}

/** A member of a new organization, signed in; their cookie header and the organization. */
function aSignedInMember(context: {
  clock: ManualClock;
  identities: InMemoryIdentityStore;
  random: ReturnType<typeof createSeededRandom>;
  ids: ReturnType<typeof createSeededIdGenerator>;
}) {
  const { clock, identities, random, ids } = context;
  const userId = UserId.generate(ids);
  const orgId = OrgId.generate(ids);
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
  const token = Buffer.from(started.token).toString('base64url');
  return { orgId, cookie: `${sessionCookieName}=${token}` };
}

function expectSecurityHeaders(headers: Readonly<Record<string, unknown>>) {
  const policy = String(headers['content-security-policy']);
  const directives = new Map(
    policy.split(';').map((directive) => {
      const [name = '', ...sources] = directive.trim().split(/\s+/);
      return [name, sources];
    }),
  );
  // No script-src of its own, so default-src governs scripts: no inline ones, no other origin.
  expect(directives.get('default-src')).toEqual(["'self'"]);
  expect(directives.has('script-src')).toBe(false);
  expect(
    [...directives.values()].flat().filter((source) => !/^'(self|none)'$/.test(source)),
  ).toEqual([]);
  expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('no-referrer');
}

describe('security headers', () => {
  const requests = [
    ['the page', '/', 200],
    ['an API answer', '/healthz', 200],
    ['a problem', '/v1/me', 401],
    ['an unknown route', '/v1/nothing', 404],
    ['a URL that cannot be decoded', '/%', 400],
  ] as const;

  it.each(requests)('are on %s, with HSTS only over https', async (_name, url, status) => {
    for (const [origins, hsts] of [
      [[testOrigin], undefined],
      [['https://crewboard.example.com'], 'max-age=31536000'],
    ] as const) {
      const { server } = await aServer({ origins });
      const response = await server.inject({
        method: 'GET',
        url,
        headers: { accept: 'text/html' },
      });
      expect(response.statusCode).toBe(status);
      expectSecurityHeaders(response.headers);
      expect(response.headers['strict-transport-security']).toBe(hsts);
    }
  });

  it('are on the live feed, which writes its own response', async () => {
    const context = await aServer({ origins: ['https://crewboard.example.com'] });
    const { orgId, cookie } = aSignedInMember(context);
    const baseUrl = await context.server.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/v1/orgs/${orgId}/events/stream`, {
      headers: { cookie },
      signal: controller.signal,
    });
    controller.abort();
    expect(response.status).toBe(200);
    expectSecurityHeaders(Object.fromEntries(response.headers));
    expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000');
  });

  it('come with a session cookie that is HttpOnly, Secure, SameSite and host-only', async () => {
    const { server } = await aServer();
    const post = (url: string, payload: Record<string, unknown>) =>
      server.inject({ method: 'POST', url, headers: { origin: testOrigin }, payload });
    const begun = (await post('/v1/auth/sign-up/options', { display_name: 'Example' })).json<{
      challenge_id: string;
      public_key: Parameters<ReturnType<typeof aSoftwareAuthenticator>['create']>[0];
    }>();
    const signedUp = await post('/v1/auth/sign-up', {
      challenge_id: begun.challenge_id,
      credential: aSoftwareAuthenticator().create(begun.public_key),
    });
    expect(signedUp.statusCode).toBe(201);
    expectSecurityHeaders(signedUp.headers);
    const cookie = String(signedUp.headers['set-cookie']);
    expect(cookie).toMatch(/^__Host-/);
    for (const attribute of [/; HttpOnly/, /; Secure/, /; SameSite=Strict/, /; Path=\//]) {
      expect(cookie).toMatch(attribute);
    }
    expect(cookie).not.toMatch(/; Domain=/i);
  });
});

function expectTooMany(response: LightMyRequestResponse, code = 'TooManyRequests') {
  expect(response.statusCode).toBe(429);
  expect(response.headers['retry-after']).toBe('60');
  expect(response.json()).toMatchObject({ code });
  expectSecurityHeaders(response.headers);
}

/** A request to each limited route, sent from `peer`, claiming `forwardedFor`. */
const limitedByAddress = [
  ['sign-in', '/v1/auth/sign-in/options', undefined, 200, 'TooManyRequests'],
  // What is no token gets the answer of a link that ended, without a look at any storage.
  ['invite link', '/v1/invite/lookup', { token: 'example' }, 404, 'TooManyRequests'],
  ['joining', '/v1/invite/accept', { token: 'example' }, 401, 'TooManyRequests'],
  // The fake registry fails if reached, so an allowed pairing request here is one that got past
  // the limiter to a 404 for its organization.
  ['pairing', '/v1/orgs/not-an-id/runner-pairings', { name: 'box' }, 404, 'TooManyPairingRequests'],
] as const;

describe.each(limitedByAddress)('the %s rate limit', (_name, url, payload, allowed, code) => {
  function sender(server: FastifyInstance) {
    return (peer: string, forwardedFor: string) =>
      server.inject({
        method: 'POST',
        url,
        remoteAddress: peer,
        headers: { origin: testOrigin, 'x-forwarded-for': forwardedFor },
        ...(payload === undefined ? {} : { payload }),
      });
  }

  it('is not escaped by a spoofed X-Forwarded-For from an untrusted peer', async () => {
    const { server, clock } = await aServer({ limit: 2, trustedProxies: ['10.0.0.1'] });
    const send = sender(server);
    expect((await send('203.0.113.9', '198.51.100.1')).statusCode).toBe(allowed);
    expect((await send('203.0.113.9', '198.51.100.2')).statusCode).toBe(allowed);
    expectTooMany(await send('203.0.113.9', '198.51.100.3'), code);
    clock.advanceMs(60_000);
    expect((await send('203.0.113.9', '198.51.100.4')).statusCode).toBe(allowed);
  });

  it('counts each client behind a trusted proxy apart', async () => {
    const { server } = await aServer({ limit: 1, trustedProxies: ['10.0.0.1'] });
    const send = sender(server);
    expect((await send('10.0.0.1', '198.51.100.1')).statusCode).toBe(allowed);
    expect((await send('10.0.0.1', '198.51.100.2')).statusCode).toBe(allowed);
    // What the client put left of its own address changes nothing.
    expectTooMany(await send('10.0.0.1', '1.1.1.1, 198.51.100.1'), code);
  });
});

describe('the session rate limit', () => {
  it('counts each session apart, and no cookie that signs nobody in', async () => {
    const context = await aServer({ limit: 2 });
    const { server } = context;
    const [first, second] = [aSignedInMember(context), aSignedInMember(context)];
    const me = (cookie: string) =>
      server.inject({ method: 'GET', url: '/v1/seeds', headers: { cookie } });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const madeUp = `${sessionCookieName}=${'A'.repeat(43)}`;
      expect((await me(madeUp)).statusCode).toBe(401);
    }
    expect((await me(first.cookie)).statusCode).toBe(200);
    // A request refused for its organization still counts: it is the same session asking.
    const elsewhere = await server.inject({
      method: 'GET',
      url: `/v1/orgs/${second.orgId}/events/stream`,
      headers: { cookie: first.cookie },
    });
    expect(elsewhere.statusCode).toBe(403);
    expectTooMany(await me(first.cookie));
    expect((await me(second.cookie)).statusCode).toBe(200);
  });
});
