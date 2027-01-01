import { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  decideInvite,
  decideInviteRevocation,
  decideJoin,
  inviteLifetimeMs,
  isInviteOpen,
  maxOpenInvites,
  parseInviteTokenHash,
  revokeInvites,
  type Invite,
  type JoinStanding,
} from './invites.ts';

const startEpochMs = 1_800_000_000_000;
const seedClock = createManualClock({ startEpochMs });
const ids = createSeededIdGenerator(seedClock, createSeededRandom(60));
const orgId = OrgId.generate(ids);
const [admin, guest, other] = [
  UserId.generate(ids),
  UserId.generate(ids),
  UserId.generate(ids),
] as const;

const at = (epochMs = startEpochMs) => ({
  clock: createManualClock({ startEpochMs: epochMs }),
  ids,
});

function anInvite(changes: Partial<Invite> = {}): Invite {
  const made = decideInvite(
    at(),
    { actorRole: 'admin', openInvites: 0 },
    { orgId, createdBy: admin },
  );
  if (!made.ok) {
    throw new Error(made.error.message);
  }
  return { ...made.value.invite, ...changes };
}

const standing = (changes: Partial<JoinStanding> = {}): JoinStanding => ({
  ...{ invite: anInvite(), inviterRole: 'admin', role: undefined },
  ...changes,
});

describe('making an invite', () => {
  it('lets an admin make one that lasts seven days', () => {
    const made = decideInvite(
      at(),
      { actorRole: 'admin', openInvites: 0 },
      { orgId, createdBy: admin },
    );
    expect(made).toMatchObject({
      ok: true,
      value: {
        invite: {
          ...{ orgId, createdBy: admin, createdAtEpochMs: startEpochMs },
          expiresAtEpochMs: startEpochMs + 7 * 24 * 60 * 60 * 1_000,
          state: { kind: 'unused' },
        },
        event: {
          ...{ type: 'InviteCreated', version: 1, occurredAtEpochMs: startEpochMs },
          payload: { orgId, createdBy: admin },
        },
      },
    });
    expect(made.ok && made.value.event.payload.inviteId).toBe(made.ok && made.value.invite.id);
  });

  it('is for admins', () => {
    const asked = decideInvite(
      at(),
      { actorRole: 'member', openInvites: 0 },
      { orgId, createdBy: guest },
    );
    expect(asked).toMatchObject({ ok: false, error: { code: 'AdminRequired' } });
  });

  it('allows twenty open ones and no more', () => {
    const having = (openInvites: number) =>
      decideInvite(at(), { actorRole: 'admin', openInvites }, { orgId, createdBy: admin });
    expect(maxOpenInvites).toBe(20);
    expect(having(19).ok).toBe(true);
    expect(having(20)).toMatchObject({ ok: false, error: { code: 'TooManyInvites' } });
  });

  it('takes only 32 bytes as the hash of a token', () => {
    expect(parseInviteTokenHash(new Uint8Array(32))).toHaveLength(32);
    expect(parseInviteTokenHash(new Uint8Array(31))).toBeUndefined();
    expect(parseInviteTokenHash(new Uint8Array(33))).toBeUndefined();
  });
});

describe('an invite', () => {
  it('is open until the moment it expires', () => {
    const invite = anInvite();
    expect(isInviteOpen(invite, invite.expiresAtEpochMs - 1)).toBe(true);
    expect(isInviteOpen(invite, invite.expiresAtEpochMs)).toBe(false);
  });

  it.each([{ kind: 'used', usedBy: guest } as const, { kind: 'revoked' } as const])(
    'is not open once $kind',
    (state) => {
      expect(isInviteOpen(anInvite({ state }), startEpochMs)).toBe(false);
    },
  );
});

describe('revoking an invite', () => {
  const input = { orgId, revokedBy: other };

  it('lets any admin revoke an open one', () => {
    const invite = anInvite();
    expect(decideInviteRevocation(at(), { actorRole: 'admin', invite }, input)).toEqual({
      ok: true,
      value: [
        {
          ...{ type: 'InviteRevoked', version: 1, occurredAtEpochMs: startEpochMs },
          payload: { orgId, inviteId: invite.id, revokedBy: other },
        },
      ],
    });
  });

  it('is for admins', () => {
    const asked = decideInviteRevocation(
      at(),
      { actorRole: 'member', invite: anInvite() },
      { orgId, revokedBy: admin },
    );
    expect(asked).toMatchObject({ ok: false, error: { code: 'AdminRequired' } });
  });

  it.each([
    ['unknown', undefined, startEpochMs],
    ['used', anInvite({ state: { kind: 'used', usedBy: guest } }), startEpochMs],
    ['revoked', anInvite({ state: { kind: 'revoked' } }), startEpochMs],
    ['expired', anInvite(), startEpochMs + inviteLifetimeMs],
  ])('finds none that is %s', (_name, invite, now) => {
    expect(decideInviteRevocation(at(now), { actorRole: 'admin', invite }, input)).toMatchObject({
      ok: false,
      error: { code: 'InviteNotFound' },
    });
  });

  it('records one event for each', () => {
    const invites = [anInvite(), anInvite()].map(({ id }) => id);
    expect(revokeInvites(at(), invites, input).map(({ payload }) => payload.inviteId)).toEqual(
      invites,
    );
    expect(revokeInvites(at(), [], input)).toEqual([]);
  });
});

describe('joining', () => {
  it('makes the person a member, never an admin, and uses the invite up', () => {
    const invite = anInvite();
    expect(decideJoin(at(), standing({ invite }), guest)).toEqual({
      ok: true,
      value: {
        ...{ kind: 'joins', role: 'member' },
        accepted: {
          ...{ type: 'InviteAccepted', version: 1, occurredAtEpochMs: startEpochMs },
          payload: { orgId, inviteId: invite.id, acceptedBy: guest },
        },
        added: {
          ...{ type: 'MemberAdded', version: 1, occurredAtEpochMs: startEpochMs },
          payload: { orgId, userId: guest, role: 'member' },
        },
      },
    });
  });

  it('works one millisecond before the invite expires, and not when it does', () => {
    const invite = anInvite();
    const joinAt = (epochMs: number) => decideJoin(at(epochMs), standing({ invite }), guest).ok;
    expect(joinAt(invite.expiresAtEpochMs - 1)).toBe(true);
    expect(joinAt(invite.expiresAtEpochMs)).toBe(false);
  });

  it('gives every link of no use the same answer', () => {
    const answers = [
      decideJoin(at(), standing({ invite: undefined }), guest),
      decideJoin(
        at(),
        standing({ invite: anInvite({ state: { kind: 'used', usedBy: other } }) }),
        guest,
      ),
      decideJoin(at(), standing({ invite: anInvite({ state: { kind: 'revoked' } }) }), guest),
      decideJoin(at(startEpochMs + inviteLifetimeMs), standing(), guest),
      decideJoin(at(), standing({ inviterRole: 'member' }), guest),
      decideJoin(at(), standing({ inviterRole: undefined }), guest),
    ];
    expect(answers[0]).toMatchObject({ ok: false, error: { code: 'InviteNotUsable' } });
    for (const answer of answers) {
      expect(answer).toEqual(answers[0]);
    }
  });

  it('changes nothing for someone who is a member, whatever their role', () => {
    for (const role of ['admin', 'member'] as const) {
      expect(decideJoin(at(), standing({ role }), guest)).toEqual({
        ok: true,
        value: { kind: 'already-member', role },
      });
    }
  });

  it('tells whoever used it that they are a member, while they are one', () => {
    const invite = anInvite({ state: { kind: 'used', usedBy: guest } });
    // Even once their inviter left and the week is over.
    const later = at(startEpochMs + 2 * inviteLifetimeMs);
    const again = standing({ invite, inviterRole: undefined, role: 'member' });
    expect(decideJoin(later, again, guest)).toEqual({
      ok: true,
      value: { kind: 'already-member', role: 'member' },
    });
    expect(decideJoin(at(), standing({ invite }), guest).ok).toBe(false);
    // Another member learns nothing from it.
    expect(decideJoin(at(), standing({ invite, role: 'member' }), other).ok).toBe(false);
  });

  it('lets at most one person in, in any order of joining, revoking and waiting', () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant('join' as const), who: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ kind: fc.constant('revoke' as const) }),
      fc.record({ kind: fc.constant('wait' as const), days: fc.integer({ min: 0, max: 4 }) }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), (steps) => {
        const people = Array.from({ length: 4 }, () => UserId.generate(ids));
        const joined = new Set<UserId>();
        const clock = createManualClock({ startEpochMs });
        let invite = anInvite();
        for (const taken of steps) {
          if (taken.kind === 'wait') {
            clock.advanceMs(taken.days * 24 * 60 * 60_000);
          } else if (taken.kind === 'revoke') {
            const asked = decideInviteRevocation(
              { clock },
              { actorRole: 'admin', invite },
              { orgId, revokedBy: admin },
            );
            invite = asked.ok ? { ...invite, state: { kind: 'revoked' } } : invite;
          } else {
            const userId = people[taken.who] ?? guest;
            const wasOpen = isInviteOpen(invite, clock.nowEpochMs());
            const role = joined.has(userId) ? ('member' as const) : undefined;
            const decided = decideJoin({ clock }, { invite, inviterRole: 'admin', role }, userId);
            if (decided.ok && decided.value.kind === 'joins') {
              expect(wasOpen).toBe(true);
              joined.add(userId);
              invite = { ...invite, state: { kind: 'used', usedBy: userId } };
            }
          }
        }
        expect(joined.size).toBeLessThanOrEqual(1);
      }),
    );
  });
});
