import { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { EngineName } from '../engine/engine.ts';
import {
  agentRoles,
  claimableRoles,
  decideUpdateAgentProfile,
  defaultAgentProfile,
  engineFor,
  missingEngines,
  maxEnginesPerRole,
  parseRoleEngines,
  type AgentProfile,
} from './agent-profile.ts';
import { defaultRoleLimits } from './role-limits.ts';

function profileOf(engines: Record<(typeof agentRoles)[number], readonly string[]>): AgentProfile {
  const parsed = parseRoleEngines(engines);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return { revision: 1, engines: parsed.value, limits: defaultRoleLimits };
}
// Safe: valid names, as the parser's own tests show.
const named = (...names: string[]) => names as EngineName[];

describe('parseRoleEngines', () => {
  it('keeps each role’s order', () => {
    const engines = { planner: ['b', 'a'], builder: ['alt-sim', 'sim'], qa: ['sim'] };
    expect(parseRoleEngines(engines)).toEqual({ ok: true, value: engines });
  });

  it.each(agentRoles)('refuses no engine, too many or a repeated one for %s', (role) => {
    const many = Array.from({ length: maxEnginesPerRole }, (_, n) => `engine-${String(n)}`);
    const base = { planner: ['sim'], builder: ['sim'], qa: ['sim'] };
    expect(parseRoleEngines({ ...base, [role]: many }).ok).toBe(true);
    for (const names of [[], [...many, 'one-more'], ['sim', 'sim']]) {
      expect(parseRoleEngines({ ...base, [role]: names })).toEqual({
        ok: false,
        error: {
          code: 'InvalidAgentProfile',
          message: `The ${role} role needs 1 to 8 engines, each named once.`,
        },
      });
    }
    expect(parseRoleEngines({ ...base, [role]: ['Not a name'] })).toMatchObject({
      ok: false,
      error: { code: 'InvalidEngineName' },
    });
  });
});

describe('engineFor and claimableRoles', () => {
  const profile = profileOf({ planner: ['sim'], builder: ['first', 'second'], qa: ['alt-sim'] });

  it('takes the role’s first engine the runner has', () => {
    expect(engineFor(profile, 'builder', named('second', 'first'))).toBe('first');
    expect(engineFor(profile, 'builder', named('second', 'sim'))).toBe('second');
    expect(engineFor(profile, 'builder', named('sim'))).toBeUndefined();
  });

  it('lets a runner with only the simulated agent fill every role by default', () => {
    expect(claimableRoles(defaultAgentProfile, named('sim'))).toEqual(agentRoles);
  });

  it('gives a runner without a role’s engines none of its jobs', () => {
    expect(claimableRoles(profile, named('sim'))).toEqual(['planner']);
    expect(claimableRoles(profile, [])).toEqual([]);
  });

  it('names a role claimable exactly when one of its engines is there', () => {
    const name = fc.constantFrom('a', 'b', 'c', 'd');
    const some = fc.uniqueArray(name, { minLength: 1 });
    fc.assert(
      fc.property(some, some, some, fc.uniqueArray(name), (planner, builder, qa, available) => {
        const made = profileOf({ planner, builder, qa });
        const lists = { planner, builder, qa };
        expect(claimableRoles(made, named(...available))).toEqual(
          agentRoles.filter((role) => lists[role].some((engine) => available.includes(engine))),
        );
      }),
    );
  });
});

describe('missingEngines', () => {
  const profile = profileOf({ planner: ['sim'], builder: ['first', 'second'], qa: ['alt-sim'] });

  it('names every engine that would do, when no paired runner has one', () => {
    expect(missingEngines(profile, 'builder', named('sim'))).toEqual(['first', 'second']);
    expect(missingEngines(profile, 'qa', [])).toEqual(['alt-sim']);
  });

  it('is null once some runner has any of them', () => {
    expect(missingEngines(profile, 'builder', named('sim', 'second'))).toBeNull();
  });
});

describe('decideUpdateAgentProfile', () => {
  const ids = createSeededIdGenerator(
    createManualClock({ startEpochMs: 1_000 }),
    createSeededRandom(43),
  );
  const { engines } = profileOf({ planner: ['sim'], builder: ['alt-sim'], qa: ['sim'] });
  const input = {
    orgId: OrgId.generate(ids),
    updatedBy: UserId.generate(ids),
    engines,
    nowEpochMs: 1_000,
  };

  it('makes the next revision and says who made it', () => {
    expect(
      decideUpdateAgentProfile(defaultAgentProfile, { ...input, expectedRevision: 0 }),
    ).toEqual({
      ok: true,
      value: {
        type: 'AgentProfileUpdated',
        version: 2,
        occurredAtEpochMs: 1_000,
        payload: {
          orgId: input.orgId,
          updatedBy: input.updatedBy,
          profile: { revision: 1, engines, limits: defaultRoleLimits },
        },
      },
    });
  });

  it('sets the limits it is given, and keeps the ones there are without any', () => {
    const limits = { ...defaultRoleLimits, qa: { timeMinutes: 5, steps: 6, outputMib: 7 } };
    const set = decideUpdateAgentProfile(defaultAgentProfile, {
      ...{ ...input, expectedRevision: 0, limits },
    });
    const profile = set.ok ? set.value.payload.profile : defaultAgentProfile;
    expect(profile.limits).toEqual(limits);
    expect(decideUpdateAgentProfile(profile, { ...input, expectedRevision: 1 })).toMatchObject({
      value: { payload: { profile: { revision: 2, limits } } },
    });
  });

  it('refuses an edit of a revision that is no longer the latest', () => {
    expect(
      decideUpdateAgentProfile(
        { revision: 2, engines, limits: defaultRoleLimits },
        { ...input, expectedRevision: 1 },
      ),
    ).toMatchObject({ ok: false, error: { code: 'AgentProfileChanged' } });
  });
});
