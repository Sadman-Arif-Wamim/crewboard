import {
  inviteLifetimeMs,
  parseDisplayName,
  parseInviteTokenHash,
  parseOrganizationName,
  type InviteTokenHash,
  type MembershipRole,
} from '@crewboard/domain';
import { InviteId, OrgId, UserId, type Result } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
  type ManualClock,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createInMemoryIdentityStore,
  createRecordingTracer,
  type InMemoryIdentityStore,
} from '../testing.ts';
import { createInMemoryInvites, type InMemoryInvites } from './invite-test-support.ts';
import { acceptInvite, createInvite, listInvites, lookUpInvite, revokeInvite } from './invites.ts';
import { createInMemoryMembers, type InMemoryMembers } from './member-test-support.ts';
import { beginSignUp, completeInvitedSignUp } from './sign-up.ts';
import { aCredentialId, aFakeVerifier, exampleTraceId as traceId } from './test-support.ts';

const random = createSeededRandom(61);
const { signal } = createManualCancellation();
const tracer = createRecordingTracer();
const verifier = aFakeVerifier();

let clock: ManualClock;
let ids: ReturnType<typeof createSeededIdGenerator>;
let orgId: OrgId;
let store: InMemoryIdentityStore;
let members: InMemoryMembers;
let invites: InMemoryInvites;

beforeEach(() => {
  clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  ids = createSeededIdGenerator(clock, random);
  orgId = OrgId.generate(ids);
  store = createInMemoryIdentityStore();
  members = createInMemoryMembers(store.state);
  invites = createInMemoryInvites(store, members);
});

function expectOk<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a success, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

function aPerson(name = 'Example Person'): UserId {
  const id = UserId.generate(ids);
  store.state.people.set(id, { id, displayName: expectOk(parseDisplayName(name)) });
  return id;
}

function aMember(role: MembershipRole, name?: string): UserId {
  const id = aPerson(name);
  store.addMembership(orgId, expectOk(parseOrganizationName('Example Org')), id, role);
  return id;
}

function aHash(fill: number): InviteTokenHash {
  const hash = parseInviteTokenHash(new Uint8Array(32).fill(fill));
  if (hash === undefined) {
    throw new Error('Expected a hash.');
  }
  return hash;
}

const changeDeps = () => ({ clock, ids, tracer, store: invites.storeIn(orgId) });
const joinDeps = () => ({ clock, tracer, gateway: invites });
const invite = (createdBy: UserId, fill = 1) =>
  createInvite(changeDeps(), { orgId, createdBy, tokenHash: aHash(fill), traceId });
const revoke = (revokedBy: UserId, inviteId: InviteId) =>
  revokeInvite(changeDeps(), { orgId, inviteId, revokedBy, traceId });
const list = () => listInvites({ clock, tracer, reader: invites }, orgId, signal);
const lookUp = (fill = 1) => lookUpInvite(joinDeps(), aHash(fill), signal);
const accept = (userId: UserId, fill = 1) =>
  acceptInvite(joinDeps(), { tokenHash: aHash(fill), userId, traceId }, signal);

/** A new person signs up with the link whose token has the hash `fill`. */
async function signUp(fill: number, credential: number, valid = true) {
  const deps = { ...joinDeps(), ids, random, store, verifier };
  const begun = expectOk(await beginSignUp(deps, { displayName: 'Example Guest' }, signal));
  return completeInvitedSignUp(
    deps,
    {
      challengeId: begun.challenge.id,
      registration: { credentialId: aCredentialId(credential), valid },
      ...{ tokenHash: aHash(fill), traceId },
    },
    signal,
  );
}

const notUsable = { ok: false, error: { code: 'InviteNotUsable' } };

describe('making and revoking invites', () => {
  it('stores one with its event, and lists it', async () => {
    const admin = aMember('admin');
    const made = expectOk(await invite(admin));
    expect(made).toMatchObject({
      invite: { createdBy: admin, expiresAtEpochMs: clock.nowEpochMs() + inviteLifetimeMs },
      eventSeq: 1,
    });
    expect((await list()).map(({ id }) => id)).toEqual([made.invite.id]);
    expect(members.events).toEqual([
      {
        ...{ type: 'InviteCreated', traceId },
        payload: { orgId, inviteId: made.invite.id, createdBy: admin },
      },
    ]);
  });

  it('decides on the role the caller has now', async () => {
    const made = expectOk(await invite(aMember('admin')));
    const [member, outsider] = [aMember('member'), aPerson()];
    expect(await invite(member, 2)).toMatchObject({ error: { code: 'AdminRequired' } });
    expect(await invite(outsider, 2)).toMatchObject({ error: { code: 'NotAMember' } });
    expect(await revoke(member, made.invite.id)).toMatchObject({
      error: { code: 'AdminRequired' },
    });
    expect(await revoke(outsider, made.invite.id)).toMatchObject({ error: { code: 'NotAMember' } });
    expect(members.events).toHaveLength(1);
  });

  it('refuses a token used for another invite, and a twenty-first open one', async () => {
    const admin = aMember('admin');
    expectOk(await invite(admin, 1));
    expect(await invite(admin, 1)).toMatchObject({ error: { code: 'InviteTokenTaken' } });
    for (let fill = 2; fill <= 20; fill += 1) {
      expectOk(await invite(admin, fill));
    }
    expect(await invite(admin, 21)).toMatchObject({ error: { code: 'TooManyInvites' } });
    // Those that ended take no room.
    clock.advanceMs(inviteLifetimeMs);
    expect((await invite(admin, 21)).ok).toBe(true);
    expect(await list()).toHaveLength(1);
  });

  it('revokes one once, and none of another organization', async () => {
    const admin = aMember('admin');
    const { id } = expectOk(await invite(admin)).invite;
    expect(await revoke(admin, InviteId.generate(ids))).toMatchObject({
      error: { code: 'InviteNotFound' },
    });
    expect(await revoke(admin, id)).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(await list()).toEqual([]);
    expect(await revoke(admin, id)).toMatchObject({ error: { code: 'InviteNotFound' } });
  });
});

describe('opening a link', () => {
  it('says which organization it is for and who invited, and changes nothing', async () => {
    expectOk(await invite(aMember('admin', 'Ada Example')));
    for (const found of [await lookUp(), await lookUp()]) {
      expect(found).toMatchObject({
        ok: true,
        value: { organization: { id: orgId, name: 'Example Org' }, invitedBy: 'Ada Example' },
      });
    }
    expect(members.events).toHaveLength(1);
  });

  it('answers the same for a link that is wrong, used, revoked or expired', async () => {
    const admin = aMember('admin');
    expectOk(await invite(admin, 1));
    const revoked = expectOk(await invite(admin, 2)).invite;
    expectOk(await accept(aPerson(), 1));
    expectOk(await revoke(admin, revoked.id));
    expectOk(await invite(admin, 3));
    clock.advanceMs(inviteLifetimeMs);
    const answers = [await lookUp(9), await lookUp(1), await lookUp(2), await lookUp(3)];
    expect(answers[0]).toMatchObject(notUsable);
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  });
});

describe('joining when signed in', () => {
  it('makes the person a member, once, however often they ask', async () => {
    expectOk(await invite(aMember('admin')));
    const guest = aPerson();
    const organization = { orgId, name: 'Example Org', role: 'member' };
    expect(await accept(guest)).toEqual({ ok: true, value: { organization, wasMember: false } });
    expect(await accept(guest)).toEqual({ ok: true, value: { organization, wasMember: true } });
    expect(members.events.map(({ type }) => type)).toEqual([
      ...['InviteCreated', 'InviteAccepted', 'MemberAdded'],
    ]);
    expect(await accept(aPerson())).toMatchObject(notUsable);
  });

  it('leaves the link unused for someone who is a member already', async () => {
    const admin = aMember('admin');
    expectOk(await invite(admin));
    expect(await accept(admin)).toMatchObject({
      value: { organization: { role: 'admin' }, wasMember: true },
    });
    expect((await accept(aPerson())).ok).toBe(true);
  });

  it('works for nobody once whoever invited is no admin, even if the invite was left open', async () => {
    const admin = aMember('admin');
    expectOk(await invite(admin));
    store.state.memberships.set(`${orgId}/${admin}`, 'member');
    expect(await accept(aPerson())).toMatchObject(notUsable);
  });

  it('gives nobody back their place with the link they used before they were removed', async () => {
    expectOk(await invite(aMember('admin')));
    const guest = aPerson();
    expectOk(await accept(guest));
    store.state.memberships.delete(`${orgId}/${guest}`);
    expect(await accept(guest)).toMatchObject(notUsable);
  });
});

describe('signing up with a link', () => {
  it('creates the person as a member, signed in, with no organization of their own', async () => {
    expectOk(await invite(aMember('admin')));
    const signedUp = expectOk(await signUp(1, 1));
    expect(signedUp).toMatchObject({
      person: { displayName: 'Example Guest' },
      organization: { orgId, name: 'Example Org', role: 'member' },
    });
    expect([...store.state.organizations.keys()]).toEqual([orgId]);
    expect(await store.findSession(signedUp.started.token, signal)).toEqual(
      signedUp.started.session,
    );
    expect(members.events.map(({ type }) => type)).toEqual([
      ...['InviteCreated', 'InviteAccepted', 'MemberAdded'],
    ]);
  });

  it('leaves the link unused and makes nobody when the passkey does not verify', async () => {
    const admin = aMember('admin');
    expectOk(await invite(admin));
    expect(await signUp(1, 1, false)).toMatchObject({ error: { code: 'PasskeyRejected' } });
    expect([...store.state.people.keys()]).toEqual([admin]);
    expect((await signUp(1, 1)).ok).toBe(true);
  });

  it('makes nobody with a link of no use', async () => {
    const admin = aMember('admin');
    expectOk(await invite(admin));
    clock.advanceMs(inviteLifetimeMs);
    expect(await signUp(1, 1)).toMatchObject(notUsable);
    expect(await signUp(2, 2)).toMatchObject(notUsable);
    expect([...store.state.people.keys()]).toEqual([admin]);
    expect(store.state.passkeys.size).toBe(0);
  });

  it('tells a repeated sign-up to sign in, though its link is used up', async () => {
    expectOk(await invite(aMember('admin')));
    expectOk(await signUp(1, 1));
    expect(await signUp(1, 1)).toMatchObject({ error: { code: 'PasskeyAlreadyRegistered' } });
    expect(store.state.people.size).toBe(2);
  });

  it('leaves the link unused when the passkey belongs to an account', async () => {
    const admin = aMember('admin');
    expectOk(await invite(admin, 1));
    expectOk(await invite(admin, 2));
    expectOk(await signUp(1, 1));
    expect(await signUp(2, 1)).toMatchObject({ error: { code: 'PasskeyAlreadyRegistered' } });
    expect((await lookUp(2)).ok).toBe(true);
  });
});
