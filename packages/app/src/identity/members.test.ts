import {
  decideInvite,
  parseDisplayName,
  parseOrganizationName,
  type MembershipRole,
} from '@crewboard/domain';
import { OrgId, UserId, type InviteId } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { createInMemoryIdentityStore, createRecordingTracer } from '../testing.ts';
import {
  createInMemoryMembers,
  exampleJoinedAtEpochMs,
  type InMemoryMembers,
} from './member-test-support.ts';
import { changeMemberRole, listFormerMembers, listMembers, removeMember } from './members.ts';
import { exampleTraceId as traceId } from './test-support.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(214));
const { signal } = createManualCancellation();
const orgId = OrgId.generate(ids);

let store: ReturnType<typeof createInMemoryIdentityStore>;
let members: InMemoryMembers;
const tracer = createRecordingTracer();

beforeEach(() => {
  store = createInMemoryIdentityStore();
  members = createInMemoryMembers(store.state);
});

function aMember(role: MembershipRole, name = 'Example Person'): UserId {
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
  store.state.people.set(id, { id, displayName: displayName.value });
  store.addMembership(orgId, organization.value, id, role);
  return id;
}

const changeDeps = () => ({ clock, store: members.storeIn(orgId), tracer });
const setRole = (changedBy: UserId, userId: UserId, role: MembershipRole) =>
  changeMemberRole(changeDeps(), { orgId, userId, role, changedBy, traceId });
const remove = (removedBy: UserId, userId: UserId) =>
  removeMember(changeDeps(), { orgId, userId, removedBy, traceId });
/** An invite `createdBy` made while they were an admin. */
function anInviteBy(createdBy: UserId): InviteId {
  const standing = { actorRole: 'admin', openInvites: 0 } as const;
  const made = decideInvite({ clock, ids }, standing, { orgId, createdBy });
  if (!made.ok) {
    throw new Error(made.error.message);
  }
  members.invites.set(made.value.invite.id, made.value.invite);
  return made.value.invite.id;
}
const list = (afterId?: UserId, limit = 50) =>
  listMembers({ reader: members, tracer }, { orgId, afterId, limit }, signal);

describe('listing members', () => {
  it('pages through them in ID order, saying where the next page starts', async () => {
    const [first, second, third] = [
      aMember('admin', 'Ada Example'),
      aMember('member'),
      aMember('member'),
    ];
    const page = await list(undefined, 2);
    expect(page.items.map(({ id }) => id)).toEqual([first, second]);
    expect(page.items[0]).toEqual({
      ...{ id: first, displayName: 'Ada Example', role: 'admin' },
      joinedAtEpochMs: exampleJoinedAtEpochMs,
    });
    const last = await list(page.nextAfterId, 2);
    expect(last.items.map(({ id }) => id)).toEqual([third]);
    expect(last.nextAfterId).toBeUndefined();
  });

  it('answers no next page when the last person fills the page', async () => {
    aMember('admin');
    aMember('member');
    expect((await list(undefined, 2)).nextAfterId).toBeUndefined();
  });
});

describe('changing a role', () => {
  it('stores it with its event and answers the member as they are now', async () => {
    const [admin, member] = [aMember('admin'), aMember('member', 'Ben Example')];
    expect(await setRole(admin, member, 'admin')).toMatchObject({
      ok: true,
      value: { member: { id: member, displayName: 'Ben Example', role: 'admin' }, eventSeq: 1 },
    });
    expect(members.events).toEqual([
      {
        ...{ type: 'MemberRoleChanged', traceId },
        payload: { orgId, userId: member, role: 'admin', changedBy: admin },
      },
    ]);
  });

  it('records nothing for the role they have, and answers the latest event', async () => {
    const [admin, member] = [aMember('admin'), aMember('member')];
    await setRole(admin, member, 'admin');
    expect(await setRole(admin, member, 'admin')).toMatchObject({
      ok: true,
      value: { eventSeq: 1 },
    });
    expect(members.events).toHaveLength(1);
  });

  it('decides on the role the caller has now, not the one the request came in with', async () => {
    const [admin, member] = [aMember('admin'), aMember('member')];
    expect(await setRole(member, admin, 'member')).toMatchObject({
      error: { code: 'AdminRequired' },
    });
    const outsider = UserId.generate(ids);
    expect(await setRole(outsider, member, 'admin')).toMatchObject({
      error: { code: 'NotAMember' },
    });
    expect(await setRole(admin, outsider, 'admin')).toMatchObject({
      error: { code: 'MemberNotFound' },
    });
    expect(await setRole(admin, admin, 'member')).toMatchObject({ error: { code: 'LastAdmin' } });
    expect(members.events).toEqual([]);
  });
});

describe('removing a member', () => {
  it('takes them off the list and keeps the name they had', async () => {
    const [admin, member] = [aMember('admin'), aMember('member', 'Ben Example')];
    expect(await remove(admin, member)).toEqual({ ok: true, value: { eventSeq: 1 } });
    expect((await list()).items.map(({ id }) => id)).toEqual([admin]);
    const left = await listFormerMembers(
      { reader: members, tracer },
      { orgId, afterId: undefined, limit: 50 },
      signal,
    );
    expect(left.items).toEqual([
      { id: member, displayName: 'Ben Example', leftAtEpochMs: clock.nowEpochMs() },
    ]);
  });

  it('lets a member leave, once', async () => {
    aMember('admin');
    const member = aMember('member');
    expect((await remove(member, member)).ok).toBe(true);
    expect(await remove(member, member)).toMatchObject({ error: { code: 'NotAMember' } });
  });

  it('keeps the last admin', async () => {
    const admin = aMember('admin');
    aMember('member');
    expect(await remove(admin, admin)).toMatchObject({ error: { code: 'LastAdmin' } });
    expect(members.events).toEqual([]);
  });
});

describe('the invites of somebody who is no longer an admin', () => {
  it.each([
    ['is demoted', 'MemberRoleChanged', (by: UserId, who: UserId) => setRole(by, who, 'member')],
    ['is removed', 'MemberRemoved', (by: UserId, who: UserId) => remove(by, who)],
    ['steps down', 'MemberRoleChanged', (_by: UserId, who: UserId) => setRole(who, who, 'member')],
    ['leaves', 'MemberRemoved', (_by: UserId, who: UserId) => remove(who, who)],
  ])('are revoked when an admin %s, and nobody else’s', async (_what, type, act) => {
    const [admin, other] = [aMember('admin'), aMember('admin')];
    const theirs = [anInviteBy(other), anInviteBy(other)];
    const kept = anInviteBy(admin);
    // The member's event comes last, so its seq is the latest.
    expect(await act(admin, other)).toMatchObject({ ok: true, value: { eventSeq: 3 } });
    expect(theirs.map((id) => members.invites.get(id)?.state.kind)).toEqual(['revoked', 'revoked']);
    expect(members.invites.get(kept)?.state.kind).toBe('unused');
    expect(members.events.map((event) => event.type)).toEqual([
      ...['InviteRevoked', 'InviteRevoked', type],
    ]);
  });

  it('stay when the change is refused, and expired ones get no event', async () => {
    const [admin, other] = [aMember('admin'), aMember('admin')];
    const old = anInviteBy(other);
    clock.advanceMs(7 * 24 * 60 * 60_000);
    const open = anInviteBy(admin);
    await remove(admin, other);
    expect(members.invites.get(old)?.state.kind).toBe('unused');
    expect(await remove(admin, admin)).toMatchObject({ error: { code: 'LastAdmin' } });
    expect(members.invites.get(open)?.state.kind).toBe('unused');
    expect(members.events.map((event) => event.type)).toEqual(['MemberRemoved']);
  });
});
