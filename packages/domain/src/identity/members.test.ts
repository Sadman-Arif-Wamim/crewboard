import { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decideMemberRemoval, decideRoleChange, type MemberStanding } from './members.ts';
import type { MembershipRole } from './sign-up.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(213));
const deps = { clock };
const orgId = OrgId.generate(ids);
const [admin, other] = [UserId.generate(ids), UserId.generate(ids)];

const standing = (changes: Partial<MemberStanding> = {}): MemberStanding => ({
  ...{ actorRole: 'admin', role: 'member', admins: 1 },
  ...changes,
});
const change = (role: MembershipRole, userId = other) => ({
  ...{ orgId, userId, role, changedBy: admin },
});
const removal = (userId = other) => ({ orgId, userId, removedBy: admin });

describe('changing a role', () => {
  it('records who gave whom which role', () => {
    expect(decideRoleChange(deps, standing(), change('admin'))).toEqual({
      ok: true,
      value: {
        type: 'MemberRoleChanged',
        version: 1,
        occurredAtEpochMs: clock.nowEpochMs(),
        payload: { orgId, userId: other, role: 'admin', changedBy: admin },
      },
    });
  });

  it('is for admins, whoever it is about', () => {
    const asked = decideRoleChange(deps, standing({ actorRole: 'member' }), change('admin', admin));
    expect(asked).toMatchObject({ ok: false, error: { code: 'AdminRequired' } });
  });

  it('changes nothing for the role they have already, the last admin’s included', () => {
    expect(decideRoleChange(deps, standing(), change('member'))).toEqual({
      ok: true,
      value: undefined,
    });
    expect(decideRoleChange(deps, standing({ role: 'admin' }), change('admin', admin))).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it('refuses someone who is no member', () => {
    const asked = decideRoleChange(deps, standing({ role: undefined }), change('admin'));
    expect(asked).toMatchObject({ ok: false, error: { code: 'MemberNotFound' } });
  });

  it('lets an admin step down only while another remains', () => {
    const stepDown = (admins: number) =>
      decideRoleChange(deps, standing({ role: 'admin', admins }), change('member', admin));
    expect(stepDown(1)).toMatchObject({ ok: false, error: { code: 'LastAdmin' } });
    expect(stepDown(2)).toMatchObject({ ok: true, value: { payload: { role: 'member' } } });
  });
});

describe('removing a member', () => {
  it('records who removed whom', () => {
    expect(decideMemberRemoval(deps, standing(), removal())).toEqual({
      ok: true,
      value: {
        type: 'MemberRemoved',
        version: 1,
        occurredAtEpochMs: clock.nowEpochMs(),
        payload: { orgId, userId: other, removedBy: admin },
      },
    });
  });

  it('lets a member remove themselves and nobody else', () => {
    const asMember = standing({ actorRole: 'member' });
    expect(decideMemberRemoval(deps, asMember, removal(admin)).ok).toBe(true);
    expect(decideMemberRemoval(deps, asMember, removal(other))).toMatchObject({
      ok: false,
      error: { code: 'AdminRequired' },
    });
  });

  it('refuses someone who is no member, and the last admin', () => {
    expect(decideMemberRemoval(deps, standing({ role: undefined }), removal())).toMatchObject({
      ok: false,
      error: { code: 'MemberNotFound' },
    });
    const leave = decideMemberRemoval(deps, standing({ role: 'admin' }), removal(admin));
    expect(leave).toMatchObject({ ok: false, error: { code: 'LastAdmin' } });
  });
});

describe('any order of changes', () => {
  it('leaves an organization that had an admin with one', () => {
    const person = fc.integer({ min: 0, max: 4 });
    const step = fc.record({
      actor: person,
      subject: person,
      to: fc.constantFrom('admin', 'member', 'removed'),
    });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const people = Array.from({ length: 5 }, () => UserId.generate(ids));
        const roles = new Map<UserId, MembershipRole>(
          people.map((id, index) => [id, index < 2 ? 'admin' : 'member']),
        );
        for (const { actor, subject, to } of steps) {
          const [actorId, userId] = [people[actor], people[subject]];
          const actorRole = actorId === undefined ? undefined : roles.get(actorId);
          if (actorId === undefined || userId === undefined || actorRole === undefined) {
            continue;
          }
          const admins = [...roles.values()].filter((role) => role === 'admin').length;
          const now = { actorRole, role: roles.get(userId), admins };
          if (to === 'removed') {
            if (decideMemberRemoval(deps, now, { orgId, userId, removedBy: actorId }).ok) {
              roles.delete(userId);
            }
          } else if (
            decideRoleChange(deps, now, { orgId, userId, role: to, changedBy: actorId }).ok
          ) {
            roles.set(userId, to);
          }
          expect([...roles.values()]).toContain('admin');
        }
      }),
    );
  });
});
