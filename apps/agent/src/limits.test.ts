import { describe, expect, it } from 'vitest';
import { defaultLimits, limitsWithin, plannerRunMs } from './limits.ts';

const minuteMs = 60_000;
const outputBytes = 64 * 1024 * 1024;

describe('limitsWithin', () => {
  it('keeps the agent’s own limits, which are inside the runner’s defaults', () => {
    const runner = { time_ms: 60 * minuteMs, steps: 300, output_bytes: outputBytes };
    expect(limitsWithin(defaultLimits, runner)).toEqual(defaultLimits);
    const planner = { ...defaultLimits, runMs: plannerRunMs };
    expect(
      limitsWithin(planner, { time_ms: 30 * minuteMs, steps: 200, output_bytes: outputBytes }),
    ).toEqual(planner);
  });

  it('takes less when the runner allows less', () => {
    const runner = { time_ms: 6 * minuteMs, steps: 60, output_bytes: 400_000 };
    expect(limitsWithin(defaultLimits, runner)).toEqual({
      ...defaultLimits,
      ...{ runMs: 5 * minuteMs, calls: 50, writtenBytes: 100_000 },
    });
  });

  it('keeps its own when an older runner does not say', () => {
    expect(limitsWithin(defaultLimits, undefined)).toBe(defaultLimits);
  });
});
