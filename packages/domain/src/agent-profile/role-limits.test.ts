import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  defaultRoleLimits,
  parseRoleLimits,
  runLimitRanges,
  type RoleLimits,
  type RunLimits,
} from './role-limits.ts';

const roles = ['planner', 'builder', 'qa'] as const;
const kinds = ['timeMinutes', 'steps', 'outputMib'] as const;

function withLimit(role: (typeof roles)[number], change: Partial<RunLimits>): RoleLimits {
  return { ...defaultRoleLimits, [role]: { ...defaultRoleLimits[role], ...change } };
}

describe('parseRoleLimits', () => {
  it('accepts the defaults', () => {
    expect(parseRoleLimits(defaultRoleLimits)).toEqual({ ok: true, value: defaultRoleLimits });
  });

  it('accepts a limit exactly when it is a whole number in its range', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...roles),
        fc.constantFrom(...kinds),
        fc.oneof(fc.integer({ min: -5, max: 12_000 }), fc.double()),
        (role, kind, value) => {
          const { min, max } = runLimitRanges[kind];
          expect(parseRoleLimits(withLimit(role, { [kind]: value })).ok).toBe(
            Number.isInteger(value) && value >= min && value <= max,
          );
        },
      ),
    );
  });

  it('says which role’s limit is wrong, and what it may be', () => {
    expect(parseRoleLimits(withLimit('qa', { timeMinutes: 111 }))).toEqual({
      ok: false,
      error: {
        code: 'InvalidRunLimits',
        message: 'The qa role’s time limit, in minutes, must be a whole number from 1 to 110.',
      },
    });
  });
});
