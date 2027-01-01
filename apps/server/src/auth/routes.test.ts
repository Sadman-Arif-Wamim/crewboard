import {
  createInMemoryIdentityStore,
  createRecordingTracer,
  type InMemoryIdentityStore,
} from '@crewboard/app/testing';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
  type ManualClock,
} from '@crewboard/kernel/testing';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../server.ts';
import {
  aSoftwareAuthenticator,
  testOrigin,
  type CreateOptions,
  type CreationOptionsJson,
  type GetOptions,
  type RequestOptionsJson,
  type SoftwareAuthenticator,
} from '../test-support/software-authenticator.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';
import { sessionCookieName } from './cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from './unavailable.ts';
import { unlimited } from '../http/rate-limit.ts';

let server: FastifyInstance;
let store: InMemoryIdentityStore;
let clock: ManualClock;

beforeEach(async () => {
  clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(13);
  store = createInMemoryIdentityStore();
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        webAuthn: { rpId: 'localhost', rpName: 'crewboard', allowedOrigins: [testOrigin] },
        clock,
        random,
        ids: createSeededIdGenerator(clock, random),
        identityStore: store,
        signedInStoreIn: () => store,
        members: unavailableAuthDeps().members,
        invites: unavailableAuthDeps().invites,
        idempotentWrites: inMemoryIdempotentWrites(),
        traceId: () => '0af7651916cd43dd8448eb211c80319c',
        tracer: createRecordingTracer(),
        ceremonyLimiter: unlimited,
        inviteLimiter: unlimited,
        sessionLimiter: unlimited,
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
});

afterEach(async () => {
  await server.close();
});

interface Caller {
  readonly cookie?: string;
  readonly orgId?: string;
  /** `null` sends no Origin header. */
  readonly origin?: string | null;
  readonly key?: string;
}

let keys = 0;

function send(
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  caller: Caller = {},
  payload?: Record<string, unknown>,
): Promise<LightMyRequestResponse> {
  const isWrite = method !== 'GET';
  keys += 1;
  const headers: Record<string, string> = {
    ...(caller.origin === null ? {} : { origin: caller.origin ?? testOrigin }),
    ...(caller.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${caller.cookie}` }),
    ...(caller.orgId === undefined ? {} : { 'crewboard-org-id': caller.orgId }),
    ...(isWrite ? { 'idempotency-key': caller.key ?? `"example-key-${String(keys)}"` } : {}),
  };
  return server.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
}

function setCookiesOf(response: LightMyRequestResponse): readonly string[] {
  const header = response.headers['set-cookie'];
  return header === undefined ? [] : Array.isArray(header) ? header : [header];
}

function sessionCookieOf(response: LightMyRequestResponse): string {
  const cookie = setCookiesOf(response).find((line) => line.startsWith(`${sessionCookieName}=`));
  const value = cookie?.split(';')[0]?.slice(sessionCookieName.length + 1);
  if (value === undefined || value === '') {
    throw new Error('The response set no session cookie.');
  }
  return value;
}

interface CeremonyOptionsBody<Options> {
  readonly challenge_id: string;
  readonly public_key: Options;
}

async function signUpOptions(displayName = 'Example Person') {
  const response = await send(
    'POST',
    '/v1/auth/sign-up/options',
    {},
    { display_name: displayName },
  );
  expect(response.statusCode).toBe(200);
  return response.json<CeremonyOptionsBody<CreationOptionsJson & Record<string, unknown>>>();
}

async function signUp(
  authenticator: SoftwareAuthenticator,
  options: { readonly displayName?: string; readonly organizationName?: string } = {},
) {
  const begun = await signUpOptions(options.displayName);
  const response = await send(
    'POST',
    '/v1/auth/sign-up',
    {},
    {
      challenge_id: begun.challenge_id,
      credential: authenticator.create(begun.public_key),
      ...(options.organizationName === undefined
        ? {}
        : { organization_name: options.organizationName }),
    },
  );
  expect(response.statusCode).toBe(201);
  const body = response.json<{
    user: { id: string; display_name: string };
    organization: { id: string; name: string; role: string };
  }>();
  return { ...body, cookie: sessionCookieOf(response), response };
}

async function signInOptions() {
  const response = await send('POST', '/v1/auth/sign-in/options');
  expect(response.statusCode).toBe(200);
  return response.json<CeremonyOptionsBody<RequestOptionsJson & Record<string, unknown>>>();
}

async function signIn(authenticator: SoftwareAuthenticator, overrides: GetOptions = {}) {
  const begun = await signInOptions();
  return send(
    'POST',
    '/v1/auth/sign-in',
    {},
    {
      challenge_id: begun.challenge_id,
      credential: authenticator.get(begun.public_key, overrides),
    },
  );
}

async function addPasskey(
  authenticator: SoftwareAuthenticator,
  caller: Caller,
  overrides: CreateOptions = {},
) {
  const options = await send('POST', '/v1/me/passkeys/options', caller);
  expect(options.statusCode).toBe(200);
  const begun = options.json<CeremonyOptionsBody<CreationOptionsJson & Record<string, unknown>>>();
  return send('POST', '/v1/me/passkeys', caller, {
    challenge_id: begun.challenge_id,
    credential: authenticator.create(begun.public_key, overrides),
  });
}

describe('signing up', () => {
  it('asks the authenticator for a discoverable passkey with user verification', async () => {
    const begun = await signUpOptions();
    expect(begun.public_key).toMatchObject({
      rp: { id: 'localhost', name: 'crewboard' },
      user: { name: 'Example Person', displayName: 'Example Person' },
      attestation: 'none',
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'required',
      },
      extensions: { credProps: true },
    });
  });

  it('creates the person, their passkey and their organization, which they own', async () => {
    const { user, organization, cookie } = await signUp(aSoftwareAuthenticator());
    expect(user).toEqual({ id: expect.any(String) as unknown, display_name: 'Example Person' });
    expect(organization).toEqual({
      id: expect.any(String) as unknown,
      name: 'Example Person',
      role: 'admin',
    });
    const me = await send('GET', '/v1/me', { cookie });
    expect(me.json()).toEqual({ user, organizations: [organization] });
    const passkeys = await send('GET', '/v1/me/passkeys', { cookie });
    expect(passkeys.json()).toEqual({
      passkeys: [
        {
          id: expect.any(String) as unknown,
          created_at: new Date(clock.nowEpochMs()).toISOString(),
          last_used_at: null,
          transports: ['internal'],
        },
      ],
    });
  });

  it('names the organization as asked', async () => {
    const { organization } = await signUp(aSoftwareAuthenticator(), {
      organizationName: 'Example Org',
    });
    expect(organization.name).toBe('Example Org');
  });

  it('signs in with an HttpOnly, Secure, SameSite=Strict cookie that lasts seven days', async () => {
    const { response } = await signUp(aSoftwareAuthenticator());
    const [cookie] = setCookiesOf(response);
    expect(cookie).toMatch(new RegExp(`^${sessionCookieName}=[A-Za-z0-9_-]{43};`));
    const attributes = (cookie ?? '').split('; ').slice(1).sort();
    expect(attributes).toEqual([
      'HttpOnly',
      'Max-Age=604800',
      'Path=/',
      'SameSite=Strict',
      'Secure',
    ]);
  });

  it('tells a retried sign-up to sign in instead, and never creates a second account', async () => {
    const authenticator = aSoftwareAuthenticator();
    const begun = await signUpOptions();
    const body = {
      challenge_id: begun.challenge_id,
      credential: authenticator.create(begun.public_key),
    };
    const first = await send('POST', '/v1/auth/sign-up', {}, body);
    const retried = await send('POST', '/v1/auth/sign-up', {}, body);
    expect(first.statusCode).toBe(201);
    expect(retried.statusCode).toBe(409);
    expect(retried.json()).toMatchObject({
      code: 'PasskeyAlreadyRegistered',
      detail: 'This passkey is already registered. Sign in with it instead.',
    });
    expect(store.state.people.size).toBe(1);
    expect(store.state.organizations.size).toBe(1);
  });

  it('refuses a passkey created without user verification', async () => {
    const begun = await signUpOptions();
    const response = await send(
      'POST',
      '/v1/auth/sign-up',
      {},
      {
        challenge_id: begun.challenge_id,
        credential: aSoftwareAuthenticator().create(begun.public_key, { userVerified: false }),
      },
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'PasskeyRejected' });
    expect(store.state.people.size).toBe(0);
  });

  it('refuses a passkey the browser reports is not discoverable', async () => {
    const begun = await signUpOptions();
    const response = await send(
      'POST',
      '/v1/auth/sign-up',
      {},
      {
        challenge_id: begun.challenge_id,
        credential: aSoftwareAuthenticator().create(begun.public_key, { residentKey: false }),
      },
    );
    expect(response.json()).toMatchObject({
      code: 'PasskeyRejected',
      detail: 'The passkey must be discoverable (a resident key).',
    });
  });

  it('refuses a passkey created on another origin', async () => {
    const begun = await signUpOptions();
    const response = await send(
      'POST',
      '/v1/auth/sign-up',
      {},
      {
        challenge_id: begun.challenge_id,
        credential: aSoftwareAuthenticator().create(begun.public_key, {
          origin: 'https://phishing.example',
        }),
      },
    );
    expect(response.json()).toMatchObject({ code: 'PasskeyRejected' });
  });

  it('refuses an invalid display name', async () => {
    const response = await send('POST', '/v1/auth/sign-up/options', {}, { display_name: ' ' });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'InvalidName', field: 'displayName' });
  });

  it('refuses a challenge ID that is not an ID', async () => {
    const response = await send(
      'POST',
      '/v1/auth/sign-up',
      {},
      {
        challenge_id: 'not-an-id',
        credential: aSoftwareAuthenticator().create((await signUpOptions()).public_key),
      },
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidId' });
  });
});

describe('signing in', () => {
  it('asks for any passkey for this site, with user verification, naming nobody', async () => {
    const begun = await signInOptions();
    expect(begun.public_key).toMatchObject({ rpId: 'localhost', userVerification: 'required' });
    expect(begun.public_key['allowCredentials']).toBeUndefined();
  });

  it('answers the options request the same way whether or not any account exists', async () => {
    const before = await signInOptions();
    await signUp(aSoftwareAuthenticator());
    const after = await signInOptions();
    const shape = (body: typeof before) => Object.keys(body.public_key).sort();
    expect(shape(after)).toEqual(shape(before));
  });

  it('signs in with a passkey, starting a new session every time', async () => {
    const authenticator = aSoftwareAuthenticator();
    const { user, cookie: signUpCookie } = await signUp(authenticator);
    const first = await signIn(authenticator);
    const second = await signIn(authenticator);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ user });
    const cookies = [signUpCookie, sessionCookieOf(first), sessionCookieOf(second)];
    expect(new Set(cookies).size).toBe(3);
    for (const cookie of cookies) {
      expect((await send('GET', '/v1/me', { cookie })).statusCode).toBe(200);
    }
  });

  it('refuses an assertion made without user verification', async () => {
    const authenticator = aSoftwareAuthenticator();
    await signUp(authenticator);
    const response = await signIn(authenticator, { userVerified: false });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'SignInFailed' });
    expect(setCookiesOf(response)).toEqual([]);
  });

  it('gives the same answer for a forged signature and an unknown passkey', async () => {
    const authenticator = aSoftwareAuthenticator();
    await signUp(authenticator);
    const forged = await signIn(authenticator, { forgeSignature: true });
    const stranger = aSoftwareAuthenticator();
    stranger.create({ challenge: 'AAAA', rp: { id: 'localhost' }, user: { id: 'AAAA' } });
    const unknown = await signIn(stranger);
    const withoutRequestId = (response: LightMyRequestResponse) => {
      const body = response.json<Record<string, unknown>>();
      return Object.fromEntries(Object.entries(body).filter(([field]) => field !== 'request_id'));
    };
    expect(forged.statusCode).toBe(401);
    expect(withoutRequestId(unknown)).toEqual(withoutRequestId(forged));
  });

  it('refuses an assertion made on another origin', async () => {
    const authenticator = aSoftwareAuthenticator();
    await signUp(authenticator);
    const response = await signIn(authenticator, { origin: 'https://phishing.example' });
    expect(response.statusCode).toBe(401);
  });

  it('refuses a challenge used twice', async () => {
    const authenticator = aSoftwareAuthenticator();
    await signUp(authenticator);
    const begun = await signInOptions();
    const body = {
      challenge_id: begun.challenge_id,
      credential: authenticator.get(begun.public_key),
    };
    expect((await send('POST', '/v1/auth/sign-in', {}, body)).statusCode).toBe(200);
    const replayed = await send('POST', '/v1/auth/sign-in', {}, body);
    expect(replayed.statusCode).toBe(400);
    expect(replayed.json()).toMatchObject({ code: 'ChallengeInvalid', reason: 'unknown' });
  });

  it('refuses a challenge older than five minutes', async () => {
    const authenticator = aSoftwareAuthenticator();
    await signUp(authenticator);
    const begun = await signInOptions();
    clock.advanceMs(5 * 60_000);
    const response = await send(
      'POST',
      '/v1/auth/sign-in',
      {},
      { challenge_id: begun.challenge_id, credential: authenticator.get(begun.public_key) },
    );
    expect(response.json()).toMatchObject({ code: 'ChallengeInvalid', reason: 'expired' });
  });

  it('refuses a challenge issued for signing up', async () => {
    const authenticator = aSoftwareAuthenticator();
    await signUp(authenticator);
    const signUpChallenge = await signUpOptions();
    const response = await send(
      'POST',
      '/v1/auth/sign-in',
      {},
      {
        challenge_id: signUpChallenge.challenge_id,
        credential: authenticator.get({ challenge: signUpChallenge.public_key.challenge }),
      },
    );
    expect(response.json()).toMatchObject({ code: 'ChallengeInvalid', reason: 'wrong-ceremony' });
  });
});

describe('browser write requests', () => {
  it('refuses a sign-in request without an Origin', async () => {
    const response = await send('POST', '/v1/auth/sign-in/options', { origin: null });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: 'OriginNotAllowed',
      detail: 'Browser write requests must send an Origin header.',
    });
  });

  it('refuses a write from an origin that is not allowed', async () => {
    const response = await send(
      'POST',
      '/v1/auth/sign-up/options',
      { origin: 'https://phishing.example' },
      { display_name: 'Example Person' },
    );
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'OriginNotAllowed' });
    expect(store.state.challenges.size).toBe(0);
  });

  it('refuses a write that carries the session cookie but no Origin', async () => {
    const { cookie, organization } = await signUp(aSoftwareAuthenticator());
    const response = await send('POST', '/v1/auth/sign-out', {
      cookie,
      orgId: organization.id,
      origin: null,
    });
    expect(response.statusCode).toBe(403);
    expect((await send('GET', '/v1/me', { cookie })).statusCode).toBe(200);
  });

  it('lets a write without cookie or Origin, such as from the CLI, reach authentication', async () => {
    const response = await send('POST', '/v1/me/passkeys/options', { origin: null });
    expect(response.statusCode).toBe(401);
  });
});

describe('the request context', () => {
  it('refuses a write without a session with 401', async () => {
    const response = await send('POST', '/v1/me/passkeys/options');
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'Unauthenticated' });
  });

  it('refuses a write that selects no organization with 400', async () => {
    const { cookie } = await signUp(aSoftwareAuthenticator());
    const response = await send('POST', '/v1/me/passkeys/options', { cookie });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'OrganizationRequired' });
  });

  it('refuses a write for an organization the person is not a member of with 403', async () => {
    const { cookie } = await signUp(aSoftwareAuthenticator());
    const other = await signUp(aSoftwareAuthenticator(), { displayName: 'Another Person' });
    const response = await send('POST', '/v1/me/passkeys/options', {
      cookie,
      orgId: other.organization.id,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'NotAMember' });
  });

  it('refuses a cookie that is not a session token', async () => {
    const { organization } = await signUp(aSoftwareAuthenticator());
    const response = await send('POST', '/v1/me/passkeys/options', {
      cookie: 'example-forged-cookie',
      orgId: organization.id,
    });
    expect(response.statusCode).toBe(401);
  });

  it('refuses a session left idle for 24 hours, and one older than seven days', async () => {
    const { cookie } = await signUp(aSoftwareAuthenticator());
    clock.advanceMs(24 * 60 * 60_000 - 1);
    expect((await send('GET', '/v1/me', { cookie })).statusCode).toBe(200);
    for (let day = 1; day < 7; day += 1) {
      clock.advanceMs(23 * 60 * 60_000);
      expect((await send('GET', '/v1/me', { cookie })).statusCode).toBe(200);
    }
    clock.advanceMs(23 * 60 * 60_000);
    expect((await send('GET', '/v1/me', { cookie })).statusCode).toBe(401);

    const idle = await signUp(aSoftwareAuthenticator(), { displayName: 'Another Person' });
    clock.advanceMs(24 * 60 * 60_000);
    expect((await send('GET', '/v1/me', { cookie: idle.cookie })).statusCode).toBe(401);
  });

  it('refuses reads without a session with 401', async () => {
    for (const url of ['/v1/me', '/v1/me/passkeys']) {
      const response = await send('GET', url);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ code: 'Unauthenticated' });
    }
  });
});

describe('signing out', () => {
  it('revokes the session and clears its cookie', async () => {
    const { cookie, organization } = await signUp(aSoftwareAuthenticator());
    const response = await send('POST', '/v1/auth/sign-out', { cookie, orgId: organization.id });
    expect(response.statusCode).toBe(204);
    const [cleared] = setCookiesOf(response);
    expect(cleared).toMatch(new RegExp(`^${sessionCookieName}=;`));
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect((await send('GET', '/v1/me', { cookie })).statusCode).toBe(401);
  });

  it('works for someone in no organization, with no key', async () => {
    const { cookie } = await signUp(aSoftwareAuthenticator());
    store.state.memberships.clear();
    expect((await send('GET', '/v1/me', { cookie })).json()).toMatchObject({ organizations: [] });
    const response = await server.inject({
      method: 'POST',
      url: '/v1/auth/sign-out',
      headers: { origin: testOrigin, cookie: `${sessionCookieName}=${cookie}` },
    });
    expect(response.statusCode).toBe(204);
    expect((await send('GET', '/v1/me', { cookie })).statusCode).toBe(401);
  });

  it('answers 401 when the session is over already', async () => {
    const { cookie } = await signUp(aSoftwareAuthenticator());
    await send('POST', '/v1/auth/sign-out', { cookie });
    expect((await send('POST', '/v1/auth/sign-out', { cookie })).statusCode).toBe(401);
  });

  it('leaves the person’s other sessions signed in', async () => {
    const authenticator = aSoftwareAuthenticator();
    const { cookie } = await signUp(authenticator);
    const other = sessionCookieOf(await signIn(authenticator));
    await send('POST', '/v1/auth/sign-out', { cookie });
    expect((await send('GET', '/v1/me', { cookie: other })).statusCode).toBe(200);
  });
});

describe('managing passkeys', () => {
  it('adds another passkey, without registering one the person already has', async () => {
    const authenticator = aSoftwareAuthenticator();
    const { cookie, organization } = await signUp(authenticator);
    const caller = { cookie, orgId: organization.id };
    const options = await send('POST', '/v1/me/passkeys/options', caller);
    expect(options.json()).toMatchObject({
      public_key: {
        excludeCredentials: [{ id: authenticator.credentialIds()[0], type: 'public-key' }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      },
    });

    clock.advanceMs(1_000);
    const added = await addPasskey(aSoftwareAuthenticator(), caller);
    expect(added.statusCode).toBe(201);
    const passkey = added.json<{ id: string }>();
    expect(added.headers['location']).toBe(`/v1/me/passkeys/${passkey.id}`);
    const listed = await send('GET', '/v1/me/passkeys', { cookie });
    expect(listed.json<{ passkeys: { id: string }[] }>().passkeys.map((p) => p.id)).toEqual([
      expect.any(String),
      passkey.id,
    ]);
  });

  it('refuses to complete with a challenge issued to someone else', async () => {
    const first = await signUp(aSoftwareAuthenticator());
    const second = await signUp(aSoftwareAuthenticator(), { displayName: 'Another Person' });
    const options = await send('POST', '/v1/me/passkeys/options', {
      cookie: first.cookie,
      orgId: first.organization.id,
    });
    const begun = options.json<CeremonyOptionsBody<CreationOptionsJson>>();
    const response = await send(
      'POST',
      '/v1/me/passkeys',
      { cookie: second.cookie, orgId: second.organization.id },
      {
        challenge_id: begun.challenge_id,
        credential: aSoftwareAuthenticator().create(begun.public_key),
      },
    );
    expect(response.json()).toMatchObject({ code: 'ChallengeInvalid', reason: 'wrong-ceremony' });
  });

  it('refuses to remove the last passkey', async () => {
    const { cookie, organization } = await signUp(aSoftwareAuthenticator());
    const listed = await send('GET', '/v1/me/passkeys', { cookie });
    const [only] = listed.json<{ passkeys: { id: string }[] }>().passkeys;
    const response = await send('DELETE', `/v1/me/passkeys/${only?.id ?? ''}`, {
      cookie,
      orgId: organization.id,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'LastPasskey' });
  });

  it('removes a passkey and ends the sessions it signed in, keeping the others', async () => {
    const authenticator = aSoftwareAuthenticator();
    const { cookie, organization } = await signUp(authenticator);
    const caller = { cookie, orgId: organization.id };
    const second = aSoftwareAuthenticator();
    const added = (await addPasskey(second, caller)).json<{ id: string }>();
    const withSecond = sessionCookieOf(await signIn(second));

    const removed = await send('DELETE', `/v1/me/passkeys/${added.id}`, caller);
    expect(removed.statusCode).toBe(204);
    expect((await send('GET', '/v1/me', { cookie: withSecond })).statusCode).toBe(401);
    expect((await send('GET', '/v1/me', { cookie })).statusCode).toBe(200);
    expect((await signIn(second)).statusCode).toBe(401);
  });

  it("refuses to remove someone else's passkey", async () => {
    const first = await signUp(aSoftwareAuthenticator());
    await addPasskey(aSoftwareAuthenticator(), {
      cookie: first.cookie,
      orgId: first.organization.id,
    });
    const second = await signUp(aSoftwareAuthenticator(), { displayName: 'Another Person' });
    const [theirs] = (await send('GET', '/v1/me/passkeys', { cookie: second.cookie })).json<{
      passkeys: { id: string }[];
    }>().passkeys;
    const response = await send('DELETE', `/v1/me/passkeys/${theirs?.id ?? ''}`, {
      cookie: first.cookie,
      orgId: first.organization.id,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'PasskeyNotFound' });
  });

  it('refuses a passkey ID that is not an ID', async () => {
    const { cookie, organization } = await signUp(aSoftwareAuthenticator());
    const response = await send('DELETE', '/v1/me/passkeys/not-an-id', {
      cookie,
      orgId: organization.id,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidId' });
  });

  it('replays a removal sent again with the same Idempotency-Key', async () => {
    const { cookie, organization } = await signUp(aSoftwareAuthenticator());
    const caller = { cookie, orgId: organization.id };
    const added = (await addPasskey(aSoftwareAuthenticator(), caller)).json<{ id: string }>();
    const once = { ...caller, key: '"remove-once"' };
    const first = await send('DELETE', `/v1/me/passkeys/${added.id}`, once);
    const again = await send('DELETE', `/v1/me/passkeys/${added.id}`, once);
    expect(first.statusCode).toBe(204);
    expect(again.statusCode).toBe(204);
    expect(again.headers['idempotent-replayed']).toBe('true');
  });
});
