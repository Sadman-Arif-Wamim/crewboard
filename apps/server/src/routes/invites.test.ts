// The invites' routes over in-memory stores: making, listing, revoking, opening a link, and joining.
// The Postgres store, its lock and two people who act at once have tests of their own.
import { Writable } from 'node:stream';
import {
  createInMemoryIdentityStore,
  createInMemoryInvites,
  createInMemoryMembers,
  createRecordingTracer,
  type InMemoryInvites,
  type InMemoryMembers,
} from '@crewboard/app/testing';
import type { IdempotentWrites } from '@crewboard/db';
import {
  inviteLifetimeMs,
  parseDisplayName,
  parseOrganizationName,
  startSession,
} from '@crewboard/domain';
import { InviteId, OrgId, PasskeyId, UserId } from '@crewboard/kernel';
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
import { aLinkToken, spellingsOf } from '../test-support/invites.ts';
import {
  aSoftwareAuthenticator,
  testOrigin,
  type CreateOptions,
  type CreationOptionsJson,
  type SoftwareAuthenticator,
} from '../test-support/software-authenticator.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(216);
const ids = createSeededIdGenerator(clock, random);

let orgId: OrgId;
let identities: ReturnType<typeof createInMemoryIdentityStore>;
let members: InMemoryMembers;
let invites: InMemoryInvites;
let tracer: ReturnType<typeof createRecordingTracer>;
let server: FastifyInstance;
/** Every log line, and everything stored with an idempotency key. */
let logged: string[];
let recorded: unknown[];
/** Makes the next join fail, as a database that went away would. */
let joinFails: boolean;
let keys = 0;

beforeEach(async () => {
  orgId = OrgId.generate(ids);
  identities = createInMemoryIdentityStore();
  members = createInMemoryMembers(identities.state);
  invites = createInMemoryInvites(identities, members);
  tracer = createRecordingTracer();
  [logged, recorded, joinFails] = [[], [], false];
  const writes = inMemoryIdempotentWrites();
  const idempotentWrites: IdempotentWrites = {
    run: async (request, work, options) => {
      const outcome = await writes.run(request, work, options);
      recorded.push(request, outcome);
      return outcome;
    },
  };
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logged.push(chunk.toString('utf8'));
      done();
    },
  });
  server = await buildServer(
    { logLevel: 'trace', requestTimeoutMs: 10_000, logStream },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        ...{ clock, ids, random, tracer, idempotentWrites },
        identityStore: identities,
        members: { reader: members, storeIn: (transaction) => members.storeIn(transaction.orgId) },
        invites: {
          reader: invites,
          storeIn: (transaction) => invites.storeIn(transaction.orgId),
          gateway: {
            find: (...input) => invites.find(...input),
            join: (...input) =>
              joinFails ? Promise.reject(new Error('example outage')) : invites.join(...input),
          },
        },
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

/** Somebody signed in; in the organization if they have a role. */
function aPerson(role?: 'admin' | 'member', name = 'Example Person') {
  // IDs made in the same millisecond are in no order.
  clock.advanceMs(1);
  const id = UserId.generate(ids);
  const [displayName, organization] = [
    parseDisplayName(name),
    parseOrganizationName('Example Org'),
  ];
  if (!displayName.ok || !organization.ok) {
    throw new Error('Expected valid names.');
  }
  identities.state.people.set(id, { id, displayName: displayName.value });
  if (role !== undefined) {
    identities.addMembership(orgId, organization.value, id, role);
  }
  const started = startSession(
    { clock, ids, random },
    { userId: id, passkeyId: PasskeyId.generate(ids) },
  );
  identities.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    session: started.session,
    revokedAtEpochMs: null,
  });
  return { id, cookie: `${sessionCookieName}=${Buffer.from(started.token).toString('base64url')}` };
}

function send(
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  options: { readonly cookie?: string; readonly payload?: object; readonly key?: string } = {},
) {
  keys += 1;
  return server.inject({
    ...{ method, url },
    headers: {
      origin: testOrigin,
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(url.startsWith('/v1/orgs/') && method !== 'GET'
        ? { 'idempotency-key': options.key ?? `example-key-${String(keys)}` }
        : {}),
    },
    ...(options.payload === undefined ? {} : { payload: options.payload }),
  });
}

const invitesUrl = () => `/v1/orgs/${orgId}/invites`;
const create = (cookie: string, tokenHash: string, key?: string) =>
  send('POST', invitesUrl(), {
    ...{ cookie, payload: { token_hash: tokenHash } },
    ...(key === undefined ? {} : { key }),
  });
const list = (cookie?: string) => send('GET', invitesUrl(), cookie === undefined ? {} : { cookie });
const revoke = (cookie: string, id: string) => send('DELETE', `${invitesUrl()}/${id}`, { cookie });
const lookUp = (token: string) => send('POST', '/v1/invite/lookup', { payload: { token } });
const accept = (token: string, cookie?: string) =>
  send('POST', '/v1/invite/accept', {
    ...{ payload: { token } },
    ...(cookie === undefined ? {} : { cookie }),
  });

/** An open invite's link, made by `cookie`'s admin. */
async function aLink(cookie: string) {
  const { token, tokenHash } = aLinkToken();
  const response = await create(cookie, tokenHash);
  expect(response.statusCode).toBe(201);
  return { token, tokenHash, id: response.json<{ id: string }>().id };
}

async function signUpBody(authenticator: SoftwareAuthenticator, overrides: CreateOptions = {}) {
  const begun = await send('POST', '/v1/auth/sign-up/options', {
    payload: { display_name: 'Example Guest' },
  });
  const options = begun.json<{ challenge_id: string; public_key: CreationOptionsJson }>();
  return {
    challenge_id: options.challenge_id,
    credential: authenticator.create(options.public_key, overrides),
  };
}

const signUp = async (token: string, overrides: CreateOptions = {}) =>
  send('POST', '/v1/auth/sign-up/invite', {
    payload: { ...(await signUpBody(aSoftwareAuthenticator(), overrides)), token },
  });

const withoutRequest = (body: Record<string, unknown>) => ({
  ...body,
  ...{ instance: undefined, request_id: undefined },
});

describe('an organization’s invites', () => {
  it('are made with a hash, and listed for admins with who made each and when it ends', async () => {
    const admin = aPerson('admin');
    const { tokenHash } = aLinkToken();
    const made = await create(admin.cookie, tokenHash);
    expect(made.statusCode).toBe(201);
    expect(made.headers['crewboard-event-seq']).toBe('1');
    const invite = {
      id: expect.any(String) as unknown,
      created_by: admin.id,
      created_at: new Date(clock.nowEpochMs()).toISOString(),
      expires_at: new Date(clock.nowEpochMs() + inviteLifetimeMs).toISOString(),
    };
    expect(made.json()).toEqual(invite);
    const listed = await list(admin.cookie);
    expect(listed.json()).toEqual({ items: [invite] });
    expect(listed.body).not.toContain(tokenHash);
  });

  it('are made once for a repeated request', async () => {
    const admin = aPerson('admin');
    const { tokenHash } = aLinkToken();
    const first = await create(admin.cookie, tokenHash, 'example-repeated');
    const again = await create(admin.cookie, tokenHash, 'example-repeated');
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
    expect(invites.tokenHashes.size).toBe(1);
  });

  it('are for admins only', async () => {
    const admin = aPerson('admin');
    const { id } = await aLink(admin.cookie);
    const member = aPerson('member');
    const stranger = aPerson();
    for (const { cookie, code } of [
      { cookie: member.cookie, code: 'AdminRequired' },
      { cookie: stranger.cookie, code: 'NotAMember' },
    ]) {
      const answers = [
        await list(cookie),
        await create(cookie, aLinkToken().tokenHash),
        await revoke(cookie, id),
      ];
      for (const answer of answers) {
        expect(answer.statusCode).toBe(403);
        expect(answer.json()).toMatchObject({ code });
        expect(answer.body).not.toContain(admin.id);
      }
    }
    expect((await list()).statusCode).toBe(401);
  });

  it('refuse a hash of the wrong length, one in use, and a twenty-first open invite', async () => {
    const { cookie } = aPerson('admin');
    expect((await create(cookie, 'example')).statusCode).toBe(400);
    const { tokenHash } = await aLink(cookie);
    const taken = await create(cookie, tokenHash);
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ code: 'InviteTokenTaken' });
    for (let made = 1; made < 20; made += 1) {
      await aLink(cookie);
    }
    const over = await create(cookie, aLinkToken().tokenHash);
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ code: 'TooManyInvites' });
  });

  it('are revoked once', async () => {
    const { cookie } = aPerson('admin');
    const { id, token } = await aLink(cookie);
    const revoked = await revoke(cookie, id);
    expect(revoked.statusCode).toBe(204);
    expect(revoked.headers['crewboard-event-seq']).toBe('2');
    for (const unknown of [id, InviteId.generate(ids), 'not-an-id']) {
      const again = await revoke(cookie, unknown);
      expect(again.statusCode).toBe(404);
      expect(again.json()).toMatchObject({ code: 'InviteNotFound' });
    }
    expect((await lookUp(token)).statusCode).toBe(404);
  });
});

describe('opening a link', () => {
  it('names the organization and who invited, to anyone, and changes nothing', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const { token } = await aLink(aPerson('admin', hostile).cookie);
    const found = await lookUp(token);
    expect(found.statusCode).toBe(200);
    expect(found.headers['cache-control']).toBe('no-store');
    expect(found.headers['content-type']).toContain('application/json');
    expect(found.json()).toEqual({
      organization: { id: orgId, name: 'Example Org' },
      invited_by: { display_name: hostile },
      expires_at: new Date(clock.nowEpochMs() + inviteLifetimeMs).toISOString(),
    });
    expect((await lookUp(token)).statusCode).toBe(200);
    expect(members.events).toHaveLength(1);
  });

  it('gives one answer, naming nothing, for every link that does not work', async () => {
    const admin = aPerson('admin', 'Ada Example');
    const [used, revoked, good] = [
      await aLink(admin.cookie),
      await aLink(admin.cookie),
      await aLink(admin.cookie),
    ];
    expect((await accept(used.token, aPerson().cookie)).statusCode).toBe(200);
    expect((await revoke(admin.cookie, revoked.id)).statusCode).toBe(204);
    const answers = [
      await lookUp(aLinkToken().token),
      await lookUp('example'),
      await lookUp(used.token),
      await lookUp(revoked.token),
      // The hash in the token's place.
      await lookUp(good.tokenHash),
    ];
    clock.advanceMs(inviteLifetimeMs);
    answers.push(await lookUp(good.token));
    const bodies = answers.map((answer) => {
      expect(answer.statusCode).toBe(404);
      expect(answer.headers['cache-control']).toBe('no-store');
      expect(answer.body).not.toMatch(/Example Org|Ada Example/);
      expect(answer.body).not.toContain(orgId);
      return JSON.stringify(withoutRequest(answer.json()));
    });
    expect(bodies[0]).toContain('InviteNotUsable');
    expect(new Set(bodies).size).toBe(1);
  });
});

describe('joining as somebody signed in', () => {
  it('makes them a member, though they belonged to no organization', async () => {
    const { token } = await aLink(aPerson('admin').cookie);
    const guest = aPerson();
    const organization = { id: orgId, name: 'Example Org', role: 'member' };
    const joined = await accept(token, guest.cookie);
    expect(joined.statusCode).toBe(200);
    expect(joined.json()).toEqual({ organization, already_member: false });
    const me = await send('GET', '/v1/me', { cookie: guest.cookie });
    expect(me.json()).toMatchObject({ organizations: [organization] });
    // As after an answer that was lost.
    expect((await accept(token, guest.cookie)).json()).toEqual({
      ...{ organization, already_member: true },
    });
  });

  it('tells a member so, and leaves the link for somebody else', async () => {
    const admin = aPerson('admin');
    const { token } = await aLink(admin.cookie);
    expect((await accept(token, admin.cookie)).json()).toMatchObject({
      ...{ organization: { role: 'admin' }, already_member: true },
    });
    expect((await lookUp(token)).statusCode).toBe(200);
    expect((await accept(token, aPerson().cookie)).json()).toMatchObject({ already_member: false });
  });

  it('needs a session, and the token itself', async () => {
    const { token, tokenHash } = await aLink(aPerson('admin').cookie);
    expect((await accept(token)).statusCode).toBe(401);
    for (const wrong of [tokenHash, 'example', aLinkToken().token]) {
      const refused = await accept(wrong, aPerson().cookie);
      expect(refused.statusCode).toBe(404);
      expect(refused.json()).toMatchObject({ code: 'InviteNotUsable' });
    }
    expect((await lookUp(token)).statusCode).toBe(200);
  });
});

describe('signing up with a link', () => {
  it('creates a member who is signed in and has no organization of their own', async () => {
    const { token } = await aLink(aPerson('admin').cookie);
    const response = await signUp(token);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      user: { id: expect.any(String) as unknown, display_name: 'Example Guest' },
      organization: { id: orgId, name: 'Example Org', role: 'member' },
    });
    const cookie = String(response.headers['set-cookie']).split(';')[0] ?? '';
    const me = await send('GET', '/v1/me', { cookie });
    expect(me.json<{ organizations: object[] }>().organizations).toHaveLength(1);
    expect((await lookUp(token)).statusCode).toBe(404);
  });

  it('leaves the link unused, and makes nobody, when it fails', async () => {
    const { token, tokenHash } = await aLink(aPerson('admin').cookie);
    expect((await signUp(token, { userVerified: false })).statusCode).toBe(400);
    expect((await signUp(tokenHash)).statusCode).toBe(404);
    expect((await signUp('example')).statusCode).toBe(404);
    joinFails = true;
    expect((await signUp(token)).statusCode).toBe(500);
    joinFails = false;
    expect(identities.state.people.size).toBe(1);
    expect((await signUp(token)).statusCode).toBe(201);
  });

  it('tells a repeated sign-up to sign in, and makes no second account', async () => {
    const { token } = await aLink(aPerson('admin').cookie);
    const payload = { ...(await signUpBody(aSoftwareAuthenticator())), token };
    expect((await send('POST', '/v1/auth/sign-up/invite', { payload })).statusCode).toBe(201);
    const again = await send('POST', '/v1/auth/sign-up/invite', { payload });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'PasskeyAlreadyRegistered' });
    expect(identities.state.people.size).toBe(2);
  });
});

describe('the token of a link', () => {
  it('is in no log, span, event, stored response or error after a whole sign-up', async () => {
    const admin = aPerson('admin');
    const link = await aLink(admin.cookie);
    await lookUp(link.token);
    joinFails = true;
    const failed = await signUp(link.token);
    joinFails = false;
    const joined = await signUp(link.token);
    const other = await aLink(admin.cookie);
    await accept(other.token, aPerson().cookie);
    // Refused by the body's schema, which must not repeat what it refused.
    const tooLong = await lookUp(link.token.repeat(5));
    expect([failed.statusCode, joined.statusCode, tooLong.statusCode]).toEqual([500, 201, 400]);

    const places = {
      logs: logged.join(''),
      spans: JSON.stringify(tracer.spans, (_key, value: unknown) =>
        value instanceof Error ? [value.message, value.stack, value.cause] : value,
      ),
      events: JSON.stringify(members.events),
      'idempotency records': JSON.stringify(recorded),
      answers: [failed, joined, tooLong].map((answer) => answer.body).join(''),
    };
    // Each place holds something of this sign-up, so an empty one cannot pass.
    expect(places.logs).toContain('/v1/auth/sign-up/invite');
    expect(places.logs).toContain('example outage');
    expect(places.spans).toContain('completeInvitedSignUp');
    expect(places.events).toContain(link.id);
    expect(places['idempotency records']).toContain(link.id);
    expect(places.answers).toContain(orgId);
    for (const [place, text] of Object.entries(places)) {
      for (const { token } of [link, other]) {
        for (const spelling of spellingsOf(token)) {
          expect(text.includes(spelling), `${place}: ${spelling.slice(0, 8)}`).toBe(false);
        }
      }
    }
  });
});
