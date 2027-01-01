// Members on real Postgres (ADR 0059): what two admins who act at once may do, and which locks a
// change takes.
import {
  changeMemberRole,
  removeMember,
  type MemberReader,
  type OrganizationMember,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, type MembershipRole } from '@crewboard/domain';
import type { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  manyMembers,
} from '../test-support/seed.ts';
import { withOrgTransaction } from '../transaction.ts';
import {
  createMemberReader,
  membersFirstPageSql,
  membersNextPageSql,
  memberStoreIn,
} from './member-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(59));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const tracer = createRecordingTracer();
const signal = () => AbortSignal.timeout(10_000);

let postgres: TestPostgres;
let reader: MemberReader;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  reader = createMemberReader({ pool: postgres.app });
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

/** An organization with one member for each role given, in that order. */
async function anOrganizationWith<const Roles extends readonly MembershipRole[]>(roles: Roles) {
  const orgId = await anOrganization(postgres.owner, ids);
  const people: UserId[] = [];
  for (const role of roles) {
    const userId = await aUser(postgres.owner, ids);
    await aMembership(postgres.owner, { orgId, userId, role });
    people.push(userId);
  }
  // Safe: one person was added for each role.
  return { orgId, people: people as { readonly [Index in keyof Roles]: UserId } };
}

const setRole = (orgId: OrgId, changedBy: UserId, userId: UserId, role: MembershipRole) =>
  withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) =>
      changeMemberRole(
        { clock, store: memberStoreIn(transaction, eventStore), tracer },
        { orgId, userId, role, changedBy, traceId },
      ),
    { signal: signal() },
  );

const remove = (orgId: OrgId, removedBy: UserId, userId: UserId) =>
  withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) =>
      removeMember(
        { clock, store: memberStoreIn(transaction, eventStore), tracer },
        { orgId, userId, removedBy, traceId },
      ),
    { signal: signal() },
  );

const membersOf = (orgId: OrgId): Promise<readonly OrganizationMember[]> =>
  reader.members(orgId, { afterId: undefined, limit: 100 }, signal());
const leftOf = (orgId: OrgId) =>
  reader.formerMembers(orgId, { afterId: undefined, limit: 100 }, signal());
const adminsOf = async (orgId: OrgId) =>
  (await membersOf(orgId)).filter(({ role }) => role === 'admin').map(({ id }) => id);

const eventsOf = async (orgId: OrgId) =>
  (
    await postgres.owner.query<{ type: string; payload: unknown }>(
      'SELECT type, payload FROM events WHERE org_id = $1 ORDER BY seq',
      [orgId],
    )
  ).rows;

describe('changing members', () => {
  it('stores a role with its event', async () => {
    const { orgId, people } = await anOrganizationWith(['admin', 'member']);
    const [admin, member] = people;
    expect(await setRole(orgId, admin, member, 'admin')).toMatchObject({
      ok: true,
      value: { member: { id: member, displayName: 'Example User', role: 'admin' }, eventSeq: 1 },
    });
    expect((await adminsOf(orgId)).toSorted()).toEqual([admin, member].toSorted());
    expect(await eventsOf(orgId)).toEqual([
      {
        type: 'member.role_changed',
        payload: { org_id: orgId, user_id: member, role: 'admin', changed_by: admin },
      },
    ]);
  });

  it('removes a member, keeps their name, and forgets that they left once they join again', async () => {
    const { orgId, people } = await anOrganizationWith(['admin', 'member']);
    const [admin, member] = people;
    expect(await remove(orgId, admin, member)).toEqual({ ok: true, value: { eventSeq: 1 } });
    expect((await membersOf(orgId)).map(({ id }) => id)).toEqual([admin]);
    expect(await leftOf(orgId)).toEqual([
      { id: member, displayName: 'Example User', leftAtEpochMs: clock.nowEpochMs() },
    ]);
    expect(await eventsOf(orgId)).toEqual([
      {
        type: 'member.removed',
        payload: { org_id: orgId, user_id: member, removed_by: admin },
      },
    ]);

    await aMembership(postgres.owner, { orgId, userId: member, role: 'member' });
    expect((await membersOf(orgId)).map(({ id }) => id).toSorted()).toEqual(
      [admin, member].toSorted(),
    );
    expect(await leftOf(orgId)).toEqual([]);
    // And may leave again.
    expect((await remove(orgId, member, member)).ok).toBe(true);
    expect(await leftOf(orgId)).toHaveLength(1);
  });
});

describe('the open invites of somebody who is no longer an admin', () => {
  const inviteStates = async (orgId: OrgId) =>
    (
      await postgres.owner.query<{ id: string; revoked_by: string | null }>(
        'SELECT id, revoked_by FROM invites WHERE org_id = $1 ORDER BY id',
        [orgId],
      )
    ).rows;

  it.each([
    [
      ...['demoted', 'member.role_changed'],
      (orgId: OrgId, by: UserId, who: UserId) => setRole(orgId, by, who, 'member'),
    ] as const,
    [
      ...['removed', 'member.removed'],
      (orgId: OrgId, by: UserId, who: UserId) => remove(orgId, by, who),
    ] as const,
  ])('are revoked with their events when an admin is %s', async (_what, type, act) => {
    const { orgId, people } = await anOrganizationWith(['admin', 'admin']);
    const [admin, other] = people;
    const expiresAtEpochMs = clock.nowEpochMs() + 1_000;
    const theirs = await anInvite(postgres.owner, ids, {
      ...{ orgId, createdBy: other, expiresAtEpochMs },
    });
    const kept = await anInvite(postgres.owner, ids, {
      ...{ orgId, createdBy: admin, expiresAtEpochMs },
    });
    const expired = await anInvite(postgres.owner, ids, {
      ...{ orgId, createdBy: other, expiresAtEpochMs: clock.nowEpochMs() },
    });
    expect(await act(orgId, admin, other)).toMatchObject({ ok: true, value: { eventSeq: 2 } });
    const revokedBy = new Map((await inviteStates(orgId)).map((row) => [row.id, row.revoked_by]));
    expect(revokedBy.get(theirs.id)).toBe(admin);
    expect(revokedBy.get(kept.id)).toBeNull();
    expect(revokedBy.get(expired.id)).toBeNull();
    const events = await eventsOf(orgId);
    expect(events.map((event) => event.type)).toEqual(['invite.revoked', type]);
    expect(events[0]?.payload).toEqual({
      ...{ org_id: orgId, invite_id: theirs.id, revoked_by: admin },
    });
  });

  it('stay open when the change is refused', async () => {
    const { orgId, people } = await anOrganizationWith(['admin']);
    const [admin] = people;
    const expiresAtEpochMs = clock.nowEpochMs() + 1_000;
    await anInvite(postgres.owner, ids, { orgId, createdBy: admin, expiresAtEpochMs });
    expect(await remove(orgId, admin, admin)).toMatchObject({ error: { code: 'LastAdmin' } });
    expect(await inviteStates(orgId)).toMatchObject([{ revoked_by: null }]);
  });
});

describe('two admins who act at the same moment', () => {
  const rounds = Array.from({ length: 20 }, (_, round) => round);

  it.each([
    {
      what: 'demote each other',
      act: (orgId: OrgId, by: UserId, other: UserId) => setRole(orgId, by, other, 'member'),
    },
    {
      what: 'remove each other',
      act: (orgId: OrgId, by: UserId, other: UserId) => remove(orgId, by, other),
    },
    {
      what: 'both leave',
      act: (orgId: OrgId, by: UserId) => remove(orgId, by, by),
    },
    {
      what: 'both step down',
      act: (orgId: OrgId, by: UserId) => setRole(orgId, by, by, 'member'),
    },
  ])('leave one admin when they $what', async ({ act }) => {
    for (const round of rounds) {
      const { orgId, people } = await anOrganizationWith(['admin', 'admin']);
      const [first, second] = people;
      const outcomes = await Promise.all([act(orgId, first, second), act(orgId, second, first)]);
      expect(
        outcomes.filter(({ ok }) => ok),
        `round ${String(round)}`,
      ).toHaveLength(1);
      expect(await adminsOf(orgId)).toHaveLength(1);
      expect(await eventsOf(orgId)).toHaveLength(1);
    }
  });

  it('leave one admin when one leaves while being the other’s last support', async () => {
    for (const round of rounds) {
      const { orgId, people } = await anOrganizationWith(['admin', 'admin']);
      const [first, second] = people;
      const outcomes = await Promise.all([
        remove(orgId, first, first),
        setRole(orgId, second, second, 'member'),
      ]);
      expect(
        outcomes.filter(({ ok }) => ok),
        `round ${String(round)}`,
      ).toHaveLength(1);
      expect(await adminsOf(orgId)).toHaveLength(1);
    }
  });
});

describe('a change while a ticket write holds the event log’s head', () => {
  /** An organization that has an event, and so a head, with a project to add a ticket to. */
  async function aBusyOrganization() {
    const { orgId, people } = await anOrganizationWith(['admin', 'member']);
    const [admin, member] = people;
    const projectId = await aReadyProject(postgres.owner, ids, orgId);
    expect((await setRole(orgId, admin, member, 'admin')).ok).toBe(true);
    return { orgId, projectId, userId: admin, member };
  }

  it('changes a role, and the ticket is created', async () => {
    const { member, ...where } = await aBusyOrganization();
    const changed = await whileATicketWriteHoldsTheHead(
      postgres,
      { clock, ids, eventStore },
      where,
      () => setRole(where.orgId, where.userId, member, 'member'),
    );
    expect(changed).toMatchObject({ ok: true, value: { eventSeq: 3 } });
    expect((await eventsOf(where.orgId)).map(({ type }) => type)).toEqual([
      'member.role_changed',
      'ticket.created',
      'member.role_changed',
    ]);
  });

  it('removes a member, and the ticket is created', async () => {
    const { member, ...where } = await aBusyOrganization();
    const removed = await whileATicketWriteHoldsTheHead(
      postgres,
      { clock, ids, eventStore },
      where,
      () => remove(where.orgId, where.userId, member),
    );
    expect(removed).toEqual({ ok: true, value: { eventSeq: 3 } });
    expect((await membersOf(where.orgId)).map(({ id }) => id)).toEqual([where.userId]);
  });
});

describe('reading members', () => {
  it('pages through many, each once, in the order of their IDs', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const everyone = await manyMembers(postgres.owner, ids, { orgId, count: 250 });
    const read: UserId[] = [];
    let afterId: UserId | undefined;
    do {
      const page = await reader.members(orgId, { afterId, limit: 100 }, signal());
      read.push(...page.map(({ id }) => id));
      afterId = page.length === 100 ? page.at(-1)?.id : undefined;
    } while (afterId !== undefined);
    expect(read).toEqual(everyone);
  });

  it('shows an organization only its own people, here and gone', async () => {
    const mine = await anOrganizationWith(['admin']);
    const other = await anOrganizationWith(['admin']);
    await aFormerMember(postgres.owner, ids, other.orgId);
    const gone = await aFormerMember(postgres.owner, ids, mine.orgId);
    expect((await membersOf(mine.orgId)).map(({ id }) => id)).toEqual([...mine.people]);
    expect((await leftOf(mine.orgId)).map(({ id }) => id)).toEqual([gone]);
  });

  it('names org_id in both page queries, besides row-level security', () => {
    expect(membersFirstPageSql).toContain('org_id = $1');
    expect(membersNextPageSql).toContain('org_id = $1');
  });
});
