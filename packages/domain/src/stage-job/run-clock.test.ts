import { describe, expect, it } from 'vitest';
import { defaultRoleLimits, runLimitRanges } from '../agent-profile/role-limits.ts';
import {
  attemptTimeoutMs,
  jobWaitMs,
  maxBesideTurnMs,
  stageWaitMs,
  takeBackAtEpochMs,
  turnLimitMinutes,
} from './run-clock.ts';

const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;

describe('the clocks around a run', () => {
  it('leave room for two test runs of 24 hours and three setups on a runner that does not say so', () => {
    const limits = { ...defaultRoleLimits.qa, timeMinutes: runLimitRanges.timeMinutes.max };
    const takenBackMs = takeBackAtEpochMs(0, limits, undefined);
    const setupsMs = 3 * 60 * minuteMs;
    expect(limits.timeMinutes * minuteMs + 2 * dayMs + setupsMs).toBeLessThan(takenBackMs);
    expect(stageWaitMs + takenBackMs).toBeLessThan(attemptTimeoutMs(stageWaitMs));
  });

  it('do not let a runner ask for more time than any settings need', () => {
    const limits = defaultRoleLimits.builder;
    expect(takeBackAtEpochMs(5, limits, 100 * dayMs)).toBe(
      5 + limits.timeMinutes * minuteMs + maxBesideTurnMs,
    );
  });

  it('give the turn the shorter of the role’s limit and the stage’s timeout', () => {
    expect(turnLimitMinutes(defaultRoleLimits.builder, 5)).toBe(5);
    expect(turnLimitMinutes(defaultRoleLimits.builder, 43_200)).toBe(60);
  });
});

describe('how long a job waited for a runner', () => {
  const queued = {
    ...{ isQueued: true, queuedAtEpochMs: 1_000, leasedAtEpochMs: null },
    ...{ leaseExpiresAtEpochMs: null, endedAtEpochMs: null },
  };
  const leased = { ...queued, isQueued: false, leasedAtEpochMs: 4_000 };

  it.each([
    ['is queued', queued, { waitedMs: 9_000, isWaiting: true }],
    ['was given back', { ...queued, leasedAtEpochMs: 4_000 }, { waitedMs: 9_000, isWaiting: true }],
    [
      'has a runner',
      { ...leased, leaseExpiresAtEpochMs: 10_001 },
      { waitedMs: 3_000, isWaiting: false },
    ],
    [
      'has a runner that stopped answering',
      { ...leased, leaseExpiresAtEpochMs: 8_000 },
      { waitedMs: 5_000, isWaiting: true },
    ],
    ['ended', { ...leased, endedAtEpochMs: 9_000 }, { waitedMs: 3_000, isWaiting: false }],
    [
      'was given up before a runner took it',
      { ...queued, isQueued: false, endedAtEpochMs: 6_000 },
      { waitedMs: 5_000, isWaiting: false },
    ],
  ])('counts one that %s', (_what, job, expected) => {
    expect(jobWaitMs(job, 10_000)).toEqual(expected);
  });
});
