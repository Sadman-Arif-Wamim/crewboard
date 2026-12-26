import { defaultRoleLimits, maxBesideTurnMs, runLimitRanges } from '@crewboard/domain';
import { describe, expect, it } from 'vitest';
import {
  besideTurnMs,
  createTurnMeter,
  limitWords,
  turnLimitsOf,
  type LimitReason,
} from './run-limits.ts';

const limits = turnLimitsOf(defaultRoleLimits.builder, 45);

function aMeter() {
  let nowMs = 1_000;
  const reached: LimitReason[] = [];
  const meter = createTurnMeter(
    { timeMs: 60_000, steps: 2, outputBytes: 10 },
    (reason) => reached.push(reason),
    () => nowMs,
  );
  return { meter, reached, pass: (ms: number) => (nowMs += ms) };
}

describe('limitWords', () => {
  it('names the limit and its size', () => {
    expect(limitWords('time_limit_reached', limits)).toBe('Limit reached: time (45 minutes).');
    expect(limitWords('step_limit_reached', limits)).toBe('Limit reached: steps (300).');
    expect(limitWords('output_limit_reached', limits)).toBe('Limit reached: output (64 MiB).');
  });
});

describe('the turn meter', () => {
  it('counts nothing before the turn begins or after it ends', () => {
    const { meter, reached, pass } = aMeter();
    meter.output(100);
    expect(meter.usage()).toBeUndefined();

    meter.begin();
    meter.output(4);
    meter.steps(1);
    pass(500);
    meter.end();
    pass(500);
    meter.output(100);
    meter.steps(9);

    expect(meter.usage()).toEqual({ turnMs: 500, steps: 1, outputBytes: 4, tokens: null });
    expect(reached).toEqual([]);
  });

  it('allows as much as the limit, and says when it is passed', () => {
    const { meter, reached } = aMeter();
    meter.begin();
    meter.output(10);
    meter.steps(2);
    expect(reached).toEqual([]);

    meter.steps(3);
    meter.output(1);
    expect(reached).toEqual(['step_limit_reached', 'output_limit_reached']);
  });
});

describe('besideTurnMs', () => {
  it('never says more than the server allows, whatever an operator may set', () => {
    const most = besideTurnMs({
      startTimeoutMs: 600_000,
      testTimeoutMs: 24 * 3_600_000,
      setupTimeoutMs: 3_600_000,
      repositoryTimeoutMs: 600_000,
    });
    expect(most).toBeLessThanOrEqual(maxBesideTurnMs);
    // Room for every part of it: two starts, two runs of the tests, three setups, and git's work.
    expect(most).toBeGreaterThan(2 * 600_000 + 48 * 3_600_000 + 3 * 3_600_000 + 4 * 3_600_000);
  });

  it('is well within the longest turn’s token life with the default settings', () => {
    expect(runLimitRanges.timeMinutes.max).toBeLessThan(120);
  });
});
