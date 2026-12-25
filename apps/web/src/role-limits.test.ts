import { describe, expect, it } from 'vitest';
import { limitsText, parseLimits, typedLimits } from './role-limits.ts';

const limits = { time_minutes: 60, steps: 1_300, output_mib: 64 };

describe('limits', () => {
  it('read as a line, and are typed as numbers', () => {
    expect(limitsText(limits)).toBe('60 minutes, 1,300 steps, 64 MiB of output');
    expect(parseLimits(typedLimits(limits))).toEqual({ ok: true, limits });
    expect(parseLimits({ ...typedLimits(limits), steps: ' 5 ' })).toMatchObject({
      limits: { steps: 5 },
    });
  });

  it.each([
    ['time_minutes', '111', '110'],
    ['steps', '0', '10,000'],
    ['steps', '1.5', '10,000'],
    ['output_mib', '', '256'],
    ['output_mib', '-1', '256'],
  ] as const)('refuse %s of %j', (limit, text, most) => {
    expect(parseLimits({ ...typedLimits(limits), [limit]: text })).toMatchObject({
      ...{ ok: false, limit },
      message: expect.stringContaining(`from 1 to ${most}.`) as unknown,
    });
  });
});
