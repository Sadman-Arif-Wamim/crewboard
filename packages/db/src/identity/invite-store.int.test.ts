// Invites on real Postgres (ADR 0060): who gets in when joining meets a revoke, a removal, somebody
// else with the same link, or a write that holds the event log's head.
import {
  acceptInvite,
  createInvite,
  listInvites,
  lookUpInvite,
  removeMember,
  changeMemberRole,
  revokeInvite,
  type IdentityStore,
  type InviteReader,
  type JoinGateway,
  type PasskeyAlreadyRegistered,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import {
  decideJoin,
  eventCatalogue,
  inviteLifetimeMs,
  inviteNotUsable,
  newAccount,
  parseDisplayName,
  parseInviteTokenHash,
  startSession,
  type InviteNotUsable,
  type InviteTokenHash,
  type MembershipRole,
} from '@crewboard/domain';
import { err, ok, UserId, type InviteId, type OrgId, type Result } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyChain } from '../events/chain-verifier.ts';
import { createEventStore } from '../events/event-store.ts';
import { whileATicketWriteHoldsTheHead } from '../test-support/held-event-head.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import {
  aFormerMember,
  aMembership,
  anInvite,
  anOrganization,
  aReadyProject,
  aUser,
} from '../test-support/seed.ts';
import { withOrgTransaction, type OrgTransaction } from '../transaction.ts';
import { createIdentityStore } from './identity-store.ts';
import {
  createInviteReader,
  createJoinGateway,
  findInviteSql,
  inviteStoreIn,
  openInvitesSql,
} from './invite-store.ts';
import { memberStoreIn } from './member-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(60);
const ids = createSeededIdGenerator(clock, random);
const deps = { clock, ids, random };
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const tracer = createRecordingTracer();
const signal = () => AbortSignal.timeout(10_000);
const rounds = Array.from({ length: 20 }, (_, round) => round);

let postgres: TestPostgres;
let gateway: JoinGateway;
let reader: InviteReader;
let identities: IdentityStore;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  gateway = createJoinGateway({ pool: postgres.app, eventStore });
  reader = createInviteReader({ pool: postgres.app });
  identities = createIdentityStore({ pool: postgres.app, eventStore, clock });
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

function hashFrom(bytes: Uint8Array): InviteTokenHash {
  const hash = parseInviteTokenHash(new Uint8Array(bytes));
  if (hash === undefined) {
    throw new Error('Expected the hash of a token.');
  }
  return hash;
}

const aTokenHash = () => hashFrom(crypto.getRandomValues(new Uint8Array(32)));

async function aMember(orgId: OrgId, role: MembershipRole): Promise<UserId> {
  const userId = await aUser(postgres.owner, ids);
  await aMembership(postgres.owner, { orgId, userId, role });
  return userId;
}

/** An organization with two admins, and an open invite that the second one made. */
async function anInvitingOrganization() {
  const orgId = await anOrganization(postgres.owner, ids);
  const [admin, inviter] = [await aMember(orgId, 'admin'), await aMember(orgId, 'admin')];
  const invite = await anInvite(postgres.owner, ids, {
    ...{ orgId, createdBy: inviter },
    expiresAtEpochMs: clock.nowEpochMs() + inviteLifetimeMs,
  });
  return { orgId, admin, inviter, inviteId: invite.id, tokenHash: hashFrom(invite.tokenHash) };
}

const inOrg = <T>(orgId: OrgId, work: (transaction: OrgTransaction) => Promise<T>) =>
  withOrgTransaction(postgres.app, orgId, work, { signal: signal() });

const create = (orgId: OrgId, createdBy: UserId, tokenHash = aTokenHash()) =>
  inOrg(orgId, (transaction) =>
    createInvite(
      { clock, ids, tracer, store: inviteStoreIn(transaction, eventStore) },
      { orgId, createdBy, tokenHash, traceId },
    ),
  );
const revoke = (orgId: OrgId, revokedBy: UserId, inviteId: InviteId) =>
  inOrg(orgId, (transaction) =>
    revokeInvite(
      { clock, tracer, store: inviteStoreIn(transaction, eventStore) },
      { orgId, inviteId, revokedBy, traceId },
    ),
  );
const memberDeps = (transaction: OrgTransaction) => ({
  ...{ clock, tracer, store: memberStoreIn(transaction, eventStore) },
});
const remove = (orgId: OrgId, removedBy: UserId, userId: UserId) =>
  inOrg(orgId, (transaction) =>
    removeMember(memberDeps(transaction), { orgId, userId, removedBy, traceId }),
  );
const demote = (orgId: OrgId, changedBy: UserId, userId: UserId) =>
  inOrg(orgId, (transaction) =>
    changeMemberRole(memberDeps(transaction), {
      ...{ orgId, userId, role: 'member', changedBy, traceId },
    }),
  );
const accept = (tokenHash: InviteTokenHash, userId: UserId) =>
  acceptInvite({ clock, tracer, gateway }, { tokenHash, userId, traceId }, signal());

/** A new person's sign-up with a link, from the point where their passkey was checked. */
async function signUp(orgId: OrgId, tokenHash: InviteTokenHash, credentialId = aTokenHash()) {
  const displayName = parseDisplayName('Example Guest');
  if (!displayName.ok) {
    throw new Error(displayName.error.message);
  }
  const userId = UserId.generate(ids);
  const account = newAccount(deps, {
    ceremony: { kind: 'sign-up', userId, displayName: displayName.value },
    credential: {
      ...{ credentialId, publicKey: new Uint8Array(77).fill(1), signCount: 0 },
      transports: ['internal'],
    },
  });
  const started = startSession(deps, { userId, passkeyId: account.passkey.id });
  const result = await gateway.join(
    orgId,
    async (store): Promise<Result<void, InviteNotUsable | PasskeyAlreadyRegistered>> => {
      const decided = decideJoin(deps, await store.lock(tokenHash, userId), userId);
      if (!decided.ok) {
        return decided;
      }
      if (decided.value.kind !== 'joins') {
        return err(inviteNotUsable);
      }
      const created = await store.createAccount(account, started);
      if (!created.ok) {
        return created;
      }
      await store.join(decided.value, traceId);
      return ok(undefined);
    },
    signal(),
  );
  return { result, userId, started };
}

const typesOf = async (orgId: OrgId) =>
  (
    await postgres.owner.query<{ type: string }>(
      'SELECT type FROM events WHERE org_id = $1 ORDER BY seq',
      [orgId],
    )
  ).rows.map(({ type }) => type);
const membersOf = async (orgId: OrgId) =>
  (
    await postgres.owner.query<{ user_id: string }>(
      'SELECT user_id FROM memberships WHERE org_id = $1',
      [orgId],
    )
  ).rows.map((row) => row.user_id);

describe('making, listing and revoking invites', () => {
  it('stores the hash, the week it lasts, and an event without the hash', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const admin = await aMember(orgId, 'admin');
    const tokenHash = aTokenHash();
    const made = await create(orgId, admin, tokenHash);
    if (!made.ok) {
      throw new Error(made.error.message);
    }
    const { invite } = made.value;
    const rows = await postgres.owner.query('SELECT token_hash FROM invites WHERE id = $1', [
      invite.id,
    ]);
    expect(rows.rows).toEqual([{ token_hash: Buffer.from(tokenHash) }]);
    expect(await listInvites({ clock, tracer, reader }, orgId, signal())).toEqual([
      {
        ...{ id: invite.id, createdBy: admin, createdAtEpochMs: clock.nowEpochMs() },
        expiresAtEpochMs: clock.nowEpochMs() + inviteLifetimeMs,
      },
    ]);
    const events = await postgres.owner.query('SELECT payload FROM events WHERE org_id = $1', [
      orgId,
    ]);
    expect(events.rows).toEqual([
      { payload: { org_id: orgId, invite_id: invite.id, created_by: admin } },
    ]);

    expect(await revoke(orgId, admin, invite.id)).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(await listInvites({ clock, tracer, reader }, orgId, signal())).toEqual([]);
    expect(await revoke(orgId, admin, invite.id)).toMatchObject({
      error: { code: 'InviteNotFound' },
    });
  });

  it('refuses a hash that another organization’s invite has', async () => {
    const { tokenHash } = await anInvitingOrganization();
    const orgId = await anOrganization(postgres.owner, ids);
    const admin = await aMember(orgId, 'admin');
    expect(await create(orgId, admin, tokenHash)).toMatchObject({
      error: { code: 'InviteTokenTaken' },
    });
    expect(await typesOf(orgId)).toEqual([]);
  });

  it('keeps to twenty open ones when several are made at once', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const admin = await aMember(orgId, 'admin');
    const expiresAtEpochMs = clock.nowEpochMs() + 1_000;
    for (let made = 0; made < 18; made += 1) {
      await anInvite(postgres.owner, ids, { orgId, createdBy: admin, expiresAtEpochMs });
    }
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => create(orgId, admin)));
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(2);
    expect(await listInvites({ clock, tracer, reader }, orgId, signal())).toHaveLength(20);
  });

  it('leaves no open invite of an admin who is demoted while making one', async () => {
    for (const round of rounds) {
      const { orgId, admin, inviter } = await anInvitingOrganization();
      const [made, demoted] = await Promise.all([
        create(orgId, inviter),
        demote(orgId, admin, inviter),
      ]);
      expect(demoted.ok, `round ${String(round)}`).toBe(true);
      if (!made.ok) {
        expect(made.error.code).toBe('AdminRequired');
      }
      expect(await listInvites({ clock, tracer, reader }, orgId, signal())).toEqual([]);
    }
  });

  it('names org_id in the list, and finds a link by its hash alone', () => {
    expect(openInvitesSql).toContain('org_id = $1');
    expect(findInviteSql).toContain('token_hash = $1');
  });
});

describe('joining', () => {
  it('shows a link’s organization and who invited, then lets one person in', async () => {
    const { orgId, tokenHash } = await anInvitingOrganization();
    const lookUp = () => lookUpInvite({ clock, tracer, gateway }, tokenHash, signal());
    expect(await lookUp()).toMatchObject({
      ok: true,
      value: { organization: { id: orgId, name: 'Example Org' }, invitedBy: 'Example User' },
    });
    expect(await typesOf(orgId)).toEqual([]);

    const guest = await aUser(postgres.owner, ids);
    expect(await accept(tokenHash, guest)).toMatchObject({ value: { wasMember: false } });
    expect(await accept(tokenHash, guest)).toMatchObject({ value: { wasMember: true } });
    expect(await identities.roleOf(orgId, guest, signal())).toBe('member');
    expect(await typesOf(orgId)).toEqual(['invite.accepted', 'member.added']);
    expect((await inOrg(orgId, (transaction) => verifyChain(transaction))).ok).toBe(true);
    expect(await lookUp()).toMatchObject({ error: { code: 'InviteNotUsable' } });
    expect(await accept(tokenHash, await aUser(postgres.owner, ids))).toMatchObject({
      error: { code: 'InviteNotUsable' },
    });
  });

  it('names somebody who comes back as a member only', async () => {
    const { orgId, tokenHash } = await anInvitingOrganization();
    const former = await aFormerMember(postgres.owner, ids, orgId);
    expect((await accept(tokenHash, former)).ok).toBe(true);
    const left = await postgres.owner.query('SELECT 1 FROM former_members WHERE org_id = $1', [
      orgId,
    ]);
    expect(left.rows).toEqual([]);
  });

  it('signs a new person up in one transaction, into no other organization', async () => {
    const { orgId, tokenHash } = await anInvitingOrganization();
    const { result, userId, started } = await signUp(orgId, tokenHash);
    expect(result.ok).toBe(true);
    expect(await identities.organizationsOf(userId, signal())).toEqual([
      { orgId, name: 'Example Org', role: 'member' },
    ]);
    expect(await identities.findSession(started.token, signal())).toEqual(started.session);
  });

  it('undoes everything when the passkey is taken, and the link still works', async () => {
    const first = await anInvitingOrganization();
    const credentialId = aTokenHash();
    expect((await signUp(first.orgId, first.tokenHash, credentialId)).result.ok).toBe(true);

    const { orgId, tokenHash } = await anInvitingOrganization();
    const again = await signUp(orgId, tokenHash, credentialId);
    expect(again.result).toMatchObject({ error: { code: 'PasskeyAlreadyRegistered' } });
    expect(await identities.findPerson(again.userId, signal())).toBeUndefined();
    expect(await typesOf(orgId)).toEqual([]);
    expect((await signUp(orgId, tokenHash)).result.ok).toBe(true);
  });
});

describe('two people with one link at the same moment', () => {
  type Attempt = (
    orgId: OrgId,
    tokenHash: InviteTokenHash,
  ) => Promise<{ ok: boolean; who: UserId }>;
  const newcomer: Attempt = async (orgId, tokenHash) => {
    const { result, userId } = await signUp(orgId, tokenHash);
    return { ok: result.ok, who: userId };
  };
  const signedIn: Attempt = async (_orgId, tokenHash) => {
    const who = await aUser(postgres.owner, ids);
    return { ok: (await accept(tokenHash, who)).ok, who };
  };

  it.each([
    ['two new people', newcomer, newcomer],
    ['two who are signed in', signedIn, signedIn],
    ['one of each', newcomer, signedIn],
  ])('lets one of %s in', async (_name, left, right) => {
    for (const round of rounds) {
      const { orgId, admin, inviter, tokenHash } = await anInvitingOrganization();
      const outcomes = await Promise.all([left(orgId, tokenHash), right(orgId, tokenHash)]);
      const joined = outcomes.filter((outcome) => outcome.ok);
      expect(joined, `round ${String(round)}`).toHaveLength(1);
      expect((await membersOf(orgId)).toSorted()).toEqual(
        [admin, inviter, ...joined.map(({ who }) => who)].toSorted(),
      );
      expect(await typesOf(orgId)).toEqual(['invite.accepted', 'member.added']);
    }
  });

  it('lets one person in once when they ask twice', async () => {
    for (const round of rounds) {
      const { orgId, tokenHash } = await anInvitingOrganization();
      const guest = await aUser(postgres.owner, ids);
      const outcomes = await Promise.all([accept(tokenHash, guest), accept(tokenHash, guest)]);
      expect(
        outcomes.map((outcome) => outcome.ok && outcome.value.wasMember).toSorted(),
        `round ${String(round)}`,
      ).toEqual([false, true]);
      expect(await typesOf(orgId)).toEqual(['invite.accepted', 'member.added']);
    }
  });
});

describe('joining against a change that ends the invite', () => {
  type Inviting = Awaited<ReturnType<typeof anInvitingOrganization>>;
  const changes = [
    [
      ...['a revoke', ['invite.revoked']],
      ({ orgId, admin, inviteId }: Inviting) => revoke(orgId, admin, inviteId),
    ] as const,
    [
      ...['the removal of whoever invited', ['invite.revoked', 'member.removed']],
      ({ orgId, admin, inviter }: Inviting) => remove(orgId, admin, inviter),
    ] as const,
    [
      ...['the demotion of whoever invited', ['invite.revoked', 'member.role_changed']],
      ({ orgId, admin, inviter }: Inviting) => demote(orgId, admin, inviter),
    ] as const,
  ];

  it.each(changes)('lets nobody in after %s', async (_name, types, change) => {
    const inviting = await anInvitingOrganization();
    expect((await change(inviting)).ok).toBe(true);
    const guest = await aUser(postgres.owner, ids);
    expect(await accept(inviting.tokenHash, guest)).toMatchObject({
      error: { code: 'InviteNotUsable' },
    });
    const { result, userId } = await signUp(inviting.orgId, inviting.tokenHash);
    expect(result).toMatchObject({ error: { code: 'InviteNotUsable' } });
    expect(await identities.findPerson(userId, signal())).toBeUndefined();
    expect(await typesOf(inviting.orgId)).toEqual(types);
  });

  it.each(changes)('is judged one after the other with %s', async (_name, types, change) => {
    for (const round of rounds) {
      const inviting = await anInvitingOrganization();
      const { orgId, tokenHash } = inviting;
      const [{ result, userId }, changed] = await Promise.all([
        signUp(orgId, tokenHash),
        change(inviting),
      ]);
      const joinedTypes = ['invite.accepted', 'member.added'];
      const found = await typesOf(orgId);
      if (result.ok) {
        // Joined first. A revoke then finds no open invite; the member's change goes on without one.
        expect(found.slice(0, 2), `round ${String(round)}`).toEqual(joinedTypes);
        expect(found).not.toContain('invite.revoked');
        expect(changed.ok).toBe(types.length > 1);
        expect(await membersOf(orgId)).toContain(userId);
      } else {
        expect(result.error.code, `round ${String(round)}`).toBe('InviteNotUsable');
        expect(found).toEqual(types);
        expect(await identities.findPerson(userId, signal())).toBeUndefined();
      }
    }
  });

  it('lets nobody in once whoever invited is no admin, though the invite was left open', async () => {
    // As a server of the release before leaves it, which knows no invites.
    const { orgId, inviter, tokenHash } = await anInvitingOrganization();
    await postgres.owner.query(
      "UPDATE memberships SET role = 'member' WHERE org_id = $1 AND user_id = $2",
      [orgId, inviter],
    );
    expect(await accept(tokenHash, await aUser(postgres.owner, ids))).toMatchObject({
      error: { code: 'InviteNotUsable' },
    });
  });
});

describe('while a ticket write holds the event log’s head', () => {
  /** An organization with an event, and so a head, and a project to add a ticket to. */
  async function aBusyOrganization() {
    const inviting = await anInvitingOrganization();
    const { orgId, admin } = inviting;
    const projectId = await aReadyProject(postgres.owner, ids, orgId);
    expect((await create(orgId, admin)).ok).toBe(true);
    return { ...inviting, where: { orgId, projectId, userId: admin } };
  }
  const whileHeld = <T>(
    where: Awaited<ReturnType<typeof aBusyOrganization>>['where'],
    change: () => Promise<T>,
  ) => whileATicketWriteHoldsTheHead(postgres, { clock, ids, eventStore }, where, change);

  it('somebody signed in joins, and the ticket is created', async () => {
    const { where, tokenHash } = await aBusyOrganization();
    const guest = await aUser(postgres.owner, ids);
    expect((await whileHeld(where, () => accept(tokenHash, guest))).ok).toBe(true);
    expect(await typesOf(where.orgId)).toEqual([
      ...['invite.created', 'ticket.created', 'invite.accepted', 'member.added'],
    ]);
  });

  it('a new person joins, and the ticket is created', async () => {
    const { where, tokenHash } = await aBusyOrganization();
    const joined = await whileHeld(where, () => signUp(where.orgId, tokenHash));
    expect(joined.result.ok).toBe(true);
    expect(await membersOf(where.orgId)).toContain(joined.userId);
  });

  it('an invite is made and revoked, and the tickets are created', async () => {
    const { where, inviteId } = await aBusyOrganization();
    expect((await whileHeld(where, () => create(where.orgId, where.userId))).ok).toBe(true);
    const revoked = await whileHeld(where, () => revoke(where.orgId, where.userId, inviteId));
    expect(revoked.ok).toBe(true);
  });
});

describe('the application role', () => {
  it('may make invites and mark them used or revoked, and nothing else', async () => {
    const grants = await postgres.owner.query(
      `SELECT privilege_type AS privilege FROM information_schema.role_table_grants
       WHERE grantee = 'crewboard_app' AND table_schema = 'public' AND table_name = 'invites'
       ORDER BY privilege_type`,
    );
    expect(grants.rows).toEqual([{ privilege: 'INSERT' }, { privilege: 'SELECT' }]);
    const columns = await postgres.owner.query(
      `SELECT column_name AS column FROM information_schema.column_privileges
       WHERE grantee = 'crewboard_app' AND table_schema = 'public' AND table_name = 'invites'
         AND privilege_type = 'UPDATE'
       ORDER BY column_name`,
    );
    expect(columns.rows).toEqual(
      ['revoked_at', 'revoked_by', 'used_at', 'used_by'].map((column) => ({ column })),
    );
  });
});
