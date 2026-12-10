import { err, ok, type Random, type Result } from '@crewboard/kernel';
import { createManualClock, createSeededRandom } from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import type { UnsafeDatabaseRole } from './role-check.ts';
import { retryDelayMs, waitForSafeDatabaseRole, type StartupCheckDeps } from './startup.ts';

type Verdict = Result<string, UnsafeDatabaseRole>;

const unsafe: UnsafeDatabaseRole = {
  code: 'UnsafeDatabaseRole',
  message: 'The database role "postgres" is a superuser.',
  role: 'postgres',
  bypasses: ['superuser'],
};

/** Randomness that always returns the same value, as a fraction of 2^32. */
function fixedRandom(fraction: number): Random {
  return { nextUint32: () => Math.floor(fraction * 2 ** 32) };
}

/**
 * Deps whose role check gives each outcome in turn: a verdict, or an Error to throw. Sleeping
 * moves the manual clock forward instead of waiting.
 */
function someDeps(outcomes: readonly (Verdict | Error)[], random: Random = fixedRandom(0)) {
  const clock = createManualClock({ startEpochMs: 1_796_000_000_000 });
  const remaining = [...outcomes];
  const warnings: Record<string, unknown>[] = [];
  const sleeps: number[] = [];
  const deps: StartupCheckDeps = {
    checkRole: () => {
      const next = remaining.shift();
      if (next === undefined) {
        throw new Error('The role was checked more often than the test expected.');
      }
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    clock,
    random,
    sleep: (durationMs) => {
      sleeps.push(durationMs);
      clock.advanceMs(durationMs);
      return Promise.resolve();
    },
    log: {
      warn: (details) => {
        warnings.push(details);
      },
    },
  };
  return { deps, warnings, sleeps };
}

const unreachable = (): Error => new Error('connect ECONNREFUSED 127.0.0.1:5432');

describe('waitForSafeDatabaseRole', () => {
  it('reports a safe role at once', async () => {
    const { deps, warnings } = someDeps([ok('crewboard_app')]);
    await expect(waitForSafeDatabaseRole(deps, { timeoutMs: 30_000 })).resolves.toEqual({
      kind: 'safe',
      role: 'crewboard_app',
    });
    expect(warnings).toEqual([]);
  });

  it('stops at once on an unsafe role, without retrying', async () => {
    const { deps, sleeps } = someDeps([err(unsafe)]);
    await expect(waitForSafeDatabaseRole(deps, { timeoutMs: 30_000 })).resolves.toEqual({
      kind: 'unsafe',
      error: unsafe,
    });
    expect(sleeps).toEqual([]);
  });

  it('retries an unreachable database with growing delays, logging each attempt', async () => {
    const { deps, warnings, sleeps } = someDeps([
      unreachable(),
      unreachable(),
      ok('crewboard_app'),
    ]);
    await expect(waitForSafeDatabaseRole(deps, { timeoutMs: 30_000 })).resolves.toEqual({
      kind: 'safe',
      role: 'crewboard_app',
    });
    expect(sleeps).toEqual([125, 250]);
    expect(warnings).toMatchObject([
      { attempt: 1, retryInMs: 125 },
      { attempt: 2, retryInMs: 250 },
    ]);
    expect(warnings[0]?.['err']).toBeInstanceOf(Error);
  });

  it('still stops at once if the role turns out unsafe after a retry', async () => {
    const { deps } = someDeps([unreachable(), err(unsafe)]);
    await expect(waitForSafeDatabaseRole(deps, { timeoutMs: 30_000 })).resolves.toMatchObject({
      kind: 'unsafe',
    });
  });

  it('gives up once the next wait would pass the timeout', async () => {
    const failures = Array.from({ length: 20 }, unreachable);
    const { deps, warnings, sleeps } = someDeps(failures);
    const result = await waitForSafeDatabaseRole(deps, {
      timeoutMs: 2_000,
      initialDelayMs: 200,
      maxDelayMs: 1_000,
    });
    // Waits of 100, 200, 400, 500 and 500 ms reach 1,700 ms; a sixth wait of 500 ms would pass
    // the 2 second timeout, so the sixth failure is the last attempt.
    expect(sleeps).toEqual([100, 200, 400, 500, 500]);
    expect(result).toMatchObject({ kind: 'unreachable', attempts: 6 });
    expect(warnings).toHaveLength(6);
    expect(warnings.at(-1)).toMatchObject({ attempt: 6 });
    expect(warnings.at(-1)).not.toHaveProperty('retryInMs');
  });

  it('never waits in total longer than the timeout', async () => {
    const failures = Array.from({ length: 100 }, unreachable);
    const { deps, sleeps } = someDeps(failures, createSeededRandom(3));
    await waitForSafeDatabaseRole(deps, { timeoutMs: 30_000 });
    expect(sleeps.reduce((total, ms) => total + ms, 0)).toBeLessThan(30_000);
  });
});

describe('retryDelayMs', () => {
  const delays = { initialDelayMs: 250, maxDelayMs: 5_000 };

  it('doubles each attempt up to the maximum, before jitter', () => {
    const highest = fixedRandom(0.999_999_999);
    expect([1, 2, 3, 4, 5, 6, 7].map((attempt) => retryDelayMs(attempt, highest, delays))).toEqual([
      250, 500, 1_000, 2_000, 4_000, 5_000, 5_000,
    ]);
  });

  it('waits at least half the capped delay', () => {
    expect(retryDelayMs(3, fixedRandom(0), delays)).toBe(500);
    expect(retryDelayMs(3, fixedRandom(0.5), delays)).toBe(750);
  });
});
