// The members' routes over in-memory stores: who may do what, and what each answers. The Postgres
// store, its lock and the two admins who act at once have tests of their own.
import {
  createInMemoryIdentityStore,
  createInMemoryMembers,
  createRecordingTracer,
  exampleJoinedAtEpochMs,
  type InMemoryMembers,
} from '@crewboard/app/testing';
import { parseDisplayName, parseOrganizationName, startSession } from '@crewboard/domain';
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
const random = createSeededRandom(215);
const ids = createSeededIdGenerator(clock, random);
const orgId = OrgId.generate(ids);
const joinedAt = new Date(exampleJoinedAtEpochMs).toISOString();

let identities: ReturnType<typeof createInMemoryIdentityStore>;
let members: InMemoryMembers;
let server: FastifyInstance;
let keys = 0;

beforeEach(async () => {
  identities = createInMemoryIdentityStore();
  members = createInMemoryMembers(identities.state);
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        ...{ clock, ids, random },
        identityStore: identities,
        idempotentWrites: inMemoryIdempotentWrites(),
        tracer: createRecordingTracer(),
        members: { reader: members, storeIn: (transaction) => members.storeIn(transaction.orgId) },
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

/** A person signed in to the organization, or to another one. */
function aPerson(role: 'admin' | 'member', name = 'Example Person', memberOf: OrgId = orgId) {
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
  identities.addMembership(memberOf, organization.value, id, role);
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

const read = (cookie: string, list = 'members', query = '') =>
  server.inject({ url: `/v1/orgs/${orgId}/${list}${query}`, headers: { cookie } });

function write(
  cookie: string,
  method: 'PUT' | 'DELETE',
  path: string,
  options: { readonly payload?: object; readonly key?: string } = {},
) {
  keys += 1;
  return server.inject({
    method,
    url: `/v1/orgs/${orgId}/members/${path}`,
    headers: {
      cookie,
      origin: 'http://localhost:5173',
      'idempotency-key': options.key ?? `example-key-${String(keys)}`,
    },
    ...(options.payload === undefined ? {} : { payload: options.payload }),
  });
}

const setRole = (cookie: string, userId: string, role: string) =>
  write(cookie, 'PUT', `${userId}/role`, { payload: { role } });

describe('GET /v1/orgs/{org_id}/members', () => {
  it('answers names, roles and when each joined, to any member', async () => {
    const admin = aPerson('admin', 'Ada Example');
    const member = aPerson('member', 'Ben Example');
    const response = await read(member.cookie);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        { id: admin.id, display_name: 'Ada Example', role: 'admin', joined_at: joinedAt },
        { id: member.id, display_name: 'Ben Example', role: 'member', joined_at: joinedAt },
      ],
      next_cursor: null,
    });
  });

  it('pages with next_cursor, ending with null', async () => {
    const people = [aPerson('admin'), aPerson('member'), aPerson('member')];
    const cookie = people[0]?.cookie ?? '';
    const first = await read(cookie, 'members', '?limit=2');
    const { items, next_cursor: cursor } = first.json<{ items: object[]; next_cursor: string }>();
    expect(items).toHaveLength(2);
    const last = await read(cookie, 'members', `?limit=2&cursor=${cursor}`);
    expect(last.json()).toMatchObject({ items: [{ id: people[2]?.id }], next_cursor: null });
  });

  it('refuses a cursor no page returned', async () => {
    const { cookie } = aPerson('admin');
    const response = await read(cookie, 'members', '?cursor=example');
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'InvalidCursor' });
  });

  it.each(['members', 'former-members'])(
    'shows %s to nobody outside the organization',
    async (list) => {
      aPerson('admin', 'Ada Example');
      const stranger = aPerson('admin', 'Example Stranger', OrgId.generate(ids));
      const response = await read(stranger.cookie, list);
      expect(response.statusCode).toBe(403);
      expect(response.body).not.toContain('Ada Example');
      expect((await read('', list)).statusCode).toBe(401);
    },
  );
});

describe('PUT /v1/orgs/{org_id}/members/{user_id}/role', () => {
  it('changes a role, from the member’s next request on', async () => {
    const [admin, member] = [aPerson('admin'), aPerson('member', 'Ben Example')];
    const response = await setRole(admin.cookie, member.id, 'admin');
    expect(response.statusCode).toBe(200);
    expect(response.headers['crewboard-event-seq']).toBe('1');
    expect(response.json()).toEqual({
      ...{ id: member.id, display_name: 'Ben Example', role: 'admin', joined_at: joinedAt },
    });
    expect((await setRole(member.cookie, admin.id, 'member')).statusCode).toBe(200);
    expect((await setRole(admin.cookie, member.id, 'member')).json()).toMatchObject({
      code: 'AdminRequired',
    });
  });

  it('is refused for a member, even about themselves', async () => {
    aPerson('admin');
    const member = aPerson('member');
    const response = await setRole(member.cookie, member.id, 'admin');
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AdminRequired' });
    expect(members.events).toEqual([]);
  });

  it('keeps the last admin, and knows no owner', async () => {
    const admin = aPerson('admin');
    const response = await setRole(admin.cookie, admin.id, 'member');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'LastAdmin' });
    expect((await setRole(admin.cookie, admin.id, 'owner')).statusCode).toBe(400);
  });

  it.each(['not-an-id', UserId.generate(ids)])('answers 404 for %s', async (userId) => {
    const admin = aPerson('admin');
    const response = await setRole(admin.cookie, userId, 'admin');
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'MemberNotFound' });
  });
});

describe('DELETE /v1/orgs/{org_id}/members/{user_id}', () => {
  it('removes a member, who is refused from then on and named among those who left', async () => {
    const [admin, member] = [aPerson('admin'), aPerson('member', 'Ben Example')];
    const response = await write(admin.cookie, 'DELETE', member.id, { key: 'example-removal' });
    expect(response.statusCode).toBe(204);
    expect(response.headers['crewboard-event-seq']).toBe('1');
    expect((await read(member.cookie)).json()).toMatchObject({ code: 'NotAMember' });
    expect((await read(admin.cookie, 'former-members')).json()).toEqual({
      items: [
        {
          ...{ id: member.id, display_name: 'Ben Example' },
          left_at: new Date(clock.nowEpochMs()).toISOString(),
        },
      ],
      next_cursor: null,
    });

    const again = await write(admin.cookie, 'DELETE', member.id, { key: 'example-removal' });
    expect(again.statusCode).toBe(204);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(members.events).toHaveLength(1);
  });

  it('lets a member leave, and answers a retry that they are gone', async () => {
    aPerson('admin');
    const member = aPerson('member');
    const leave = () => write(member.cookie, 'DELETE', member.id, { key: 'example-leave' });
    expect((await leave()).statusCode).toBe(204);
    const retried = await leave();
    expect(retried.statusCode).toBe(403);
    expect(retried.json()).toMatchObject({ code: 'NotAMember' });
  });

  it('lets a member remove nobody else, and the last admin not leave', async () => {
    const [admin, member] = [aPerson('admin'), aPerson('member')];
    const byMember = await write(member.cookie, 'DELETE', admin.id);
    expect(byMember.json()).toMatchObject({ code: 'AdminRequired' });
    const leaving = await write(admin.cookie, 'DELETE', admin.id);
    expect(leaving.statusCode).toBe(409);
    expect(leaving.json()).toMatchObject({ code: 'LastAdmin' });
    expect((await write(admin.cookie, 'DELETE', 'not-an-id')).statusCode).toBe(404);
    expect(members.events).toEqual([]);
  });
});
