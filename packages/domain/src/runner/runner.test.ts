import { OrgId, RunnerId, RunnerPairingId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { defaultRunnerEngines } from '../engine/engine.ts';
import { parseRunnerName, type ClaimedPairing } from './pairing.ts';
import {
  authenticateRunner,
  decideRevokeRunner,
  decideRunnerPaired,
  newRunnerCredential,
  runnerActivityIntervalMs,
  runnerOfflineAfterMs,
  runnerStatus,
  type Runner,
} from './runner.ts';

const claimedAtEpochMs = 1_800_000_000_000;

function someDeps() {
  const clock = createManualClock({ startEpochMs: claimedAtEpochMs });
  const random = createSeededRandom(3);
  return { clock, random, ids: createSeededIdGenerator(clock, random) };
}

function aClaimedPairing(): ClaimedPairing {
  const deps = someDeps();
  const name = parseRunnerName('build-box');
  if (!name.ok) {
    throw new Error(name.error.message);
  }
  return {
    status: 'claimed',
    id: RunnerPairingId.generate(deps.ids),
    orgId: OrgId.generate(deps.ids),
    name: name.value,
    requestedAtEpochMs: claimedAtEpochMs - 60_000,
    expiresAtEpochMs: claimedAtEpochMs + 540_000,
    approvedBy: UserId.generate(deps.ids),
    approvedAtEpochMs: claimedAtEpochMs - 30_000,
    claimedAtEpochMs,
    runnerId: RunnerId.generate(deps.ids),
    engines: defaultRunnerEngines,
  };
}

function aRunner(): Runner {
  return decideRunnerPaired(aClaimedPairing()).runner;
}

describe('decideRunnerPaired', () => {
  it('creates the runner, seen when it claimed, and records who approved it', () => {
    const pairing = aClaimedPairing();
    expect(decideRunnerPaired(pairing)).toEqual({
      runner: {
        id: pairing.runnerId,
        orgId: pairing.orgId,
        name: 'build-box',
        approvedBy: pairing.approvedBy,
        pairedAtEpochMs: claimedAtEpochMs,
        lastSeenAtEpochMs: claimedAtEpochMs,
        engines: ['sim'],
        downloadsDependencies: null,
        problem: null,
      },
      event: {
        type: 'RunnerPaired',
        version: 1,
        occurredAtEpochMs: claimedAtEpochMs,
        payload: {
          orgId: pairing.orgId,
          runnerId: pairing.runnerId,
          approvedBy: pairing.approvedBy,
        },
      },
    });
  });
});

describe('newRunnerCredential', () => {
  it('makes a new runner ID and 32 random bytes', () => {
    const deps = someDeps();
    const first = newRunnerCredential(deps);
    const second = newRunnerCredential(deps);
    expect(RunnerId.parse(first.runnerId).ok).toBe(true);
    expect(first.credential).toHaveLength(32);
    expect(second.runnerId).not.toBe(first.runnerId);
    expect(second.credential).not.toEqual(first.credential);
  });
});

describe('runnerStatus', () => {
  it('is idle until the runner is unseen for 2 minutes, then offline', () => {
    const runner = aRunner();
    expect(runnerOfflineAfterMs).toBe(120_000);
    expect(runnerStatus(runner, claimedAtEpochMs)).toBe('idle');
    expect(runnerStatus(runner, claimedAtEpochMs + 119_999)).toBe('idle');
    expect(runnerStatus(runner, claimedAtEpochMs + 120_000)).toBe('offline');
  });
});

describe('authenticateRunner', () => {
  it('accepts a known runner, recording activity at most every 30 seconds', () => {
    const runner = aRunner();
    expect(runnerActivityIntervalMs).toBe(30_000);
    expect(authenticateRunner(runner, claimedAtEpochMs + 29_999)).toEqual({
      ok: true,
      value: { runner, recordActivity: false },
    });
    expect(authenticateRunner(runner, claimedAtEpochMs + 30_000)).toEqual({
      ok: true,
      value: { runner, recordActivity: true },
    });
  });

  it('refuses a credential that matches no runner of the organization', () => {
    expect(authenticateRunner(undefined, claimedAtEpochMs)).toEqual({
      ok: false,
      error: {
        code: 'RunnerUnauthenticated',
        message: 'The request carries no valid runner credential for this organization.',
      },
    });
  });
});

describe('decideRevokeRunner', () => {
  it('records who revoked the runner, and when', () => {
    const runner = aRunner();
    const revokedBy = UserId.generate(someDeps().ids);
    expect(decideRevokeRunner(runner, { revokedBy, nowEpochMs: claimedAtEpochMs + 5 })).toEqual({
      ok: true,
      value: {
        type: 'RunnerRevoked',
        version: 1,
        occurredAtEpochMs: claimedAtEpochMs + 5,
        payload: { orgId: runner.orgId, runnerId: runner.id, revokedBy },
      },
    });
  });

  it('refuses a runner the organization does not have, or no longer has', () => {
    const revokedBy = UserId.generate(someDeps().ids);
    expect(decideRevokeRunner(undefined, { revokedBy, nowEpochMs: claimedAtEpochMs })).toEqual({
      ok: false,
      error: {
        code: 'RunnerNotFound',
        message: 'The organization has no such runner, or it was revoked already.',
      },
    });
  });
});
