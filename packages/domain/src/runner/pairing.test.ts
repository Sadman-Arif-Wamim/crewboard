import { OrgId, RunnerId, UserId, type Random } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { defaultRunnerEngines } from '../engine/engine.ts';
import {
  approvePairing,
  attemptsLeft,
  explainUnclaimed,
  isAwaitingApproval,
  maxPairingCodeAttempts,
  maxPendingPairings,
  normalizePairingCode,
  pairingCodeAlphabet,
  pairingLifetimeMs,
  parseRunnerName,
  requestPairing,
  type ApprovedPairing,
  type ClaimedPairing,
  type PendingPairing,
  type RunnerName,
} from './pairing.ts';

const startEpochMs = 1_800_000_000_000;

function someDeps(seed = 1) {
  const clock = createManualClock({ startEpochMs });
  const random = createSeededRandom(seed);
  return { clock, random, ids: createSeededIdGenerator(clock, random) };
}

function aName(name = 'build-box'): RunnerName {
  const parsed = parseRunnerName(name);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

function aRequest(seed = 1) {
  const deps = someDeps(seed);
  const orgId = OrgId.generate(deps.ids);
  const requested = requestPairing(deps, {
    orgId,
    name: aName(),
    engines: defaultRunnerEngines,
    organization: { kind: 'found', pendingCount: 0 },
  });
  if (!requested.ok) {
    throw new Error(requested.error.message);
  }
  return { deps, orgId, ...requested.value, approver: UserId.generate(deps.ids) };
}

function approved(pairing: PendingPairing, approvedBy: UserId): ApprovedPairing {
  const result = approvePairing(pairing, startEpochMs, { approvedBy, codeMatches: true });
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function claimed(pairing: ApprovedPairing, runnerId: RunnerId): ClaimedPairing {
  return { ...pairing, status: 'claimed', claimedAtEpochMs: startEpochMs, runnerId };
}

describe('parseRunnerName', () => {
  it('trims and keeps 1 to 64 characters', () => {
    expect(parseRunnerName('  build-box  ')).toEqual({ ok: true, value: 'build-box' });
    expect(parseRunnerName('é'.repeat(64)).ok).toBe(true);
    expect(parseRunnerName('🤖'.repeat(64)).ok).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['only spaces', '   '],
    ['65 characters', 'x'.repeat(65)],
    ['a line break', 'build\nbox'],
    ['a NUL', 'build\u0000box'],
    ['a right-to-left override', 'build‮xob'],
    ['an isolate', 'build⁧box⁩'],
    ['a right-to-left mark', 'build‏box'],
    ['an Arabic letter mark', 'build؜box'],
  ])('refuses a name that is %s', (_case, name) => {
    expect(parseRunnerName(name)).toEqual({
      ok: false,
      error: {
        code: 'InvalidRunnerName',
        message:
          "A runner's name must be 1 to 64 characters, without control characters or ones that reorder text.",
      },
    });
  });
});

describe('requestPairing', () => {
  it('makes a pending request that expires in 10 minutes, with a code and a poll secret', () => {
    const { orgId, pairing, code, pollSecret } = aRequest();
    expect(pairing).toEqual({
      status: 'pending',
      id: pairing.id,
      orgId,
      name: 'build-box',
      requestedAtEpochMs: startEpochMs,
      expiresAtEpochMs: startEpochMs + pairingLifetimeMs,
      failedCodeAttempts: 0,
      engines: ['sim'],
    });
    expect(pairingLifetimeMs).toBe(600_000);
    expect(code).toMatch(/^[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}$/);
    expect(pollSecret).toHaveLength(32);
  });

  it('draws codes from the whole alphabet, and different codes for different requests', () => {
    const codes = Array.from({ length: 200 }, (_, seed) => aRequest(seed).code);
    expect(new Set(codes).size).toBe(200);
    const used = new Set(Array.from(codes.join('').replaceAll('-', '')));
    expect([...used].sort().join('')).toBe(Array.from(pairingCodeAlphabet).sort().join(''));
  });

  it('redraws a draw past the last whole alphabet, so no character is more likely', () => {
    const size = pairingCodeAlphabet.length;
    const limit = Math.floor(2 ** 32 / size) * size;
    // The first draw of each character is past the limit; the second picks the alphabet's last.
    let calls = 0;
    const random: Random = { nextUint32: () => (calls++ % 2 === 0 ? limit : size - 1) };
    const deps = { ...someDeps(), random };
    const requested = requestPairing(deps, {
      orgId: OrgId.generate(deps.ids),
      name: aName(),
      engines: defaultRunnerEngines,
      organization: { kind: 'found', pendingCount: 0 },
    });
    expect(requested.ok && requested.value.code).toBe('9999-9999');
    let below = 0;
    const justBelow: Random = { nextUint32: () => (below++ < 8 ? limit - 1 : 0) };
    const atLimit = requestPairing(
      { ...someDeps(), random: justBelow },
      {
        orgId: OrgId.generate(deps.ids),
        name: aName(),
        engines: defaultRunnerEngines,
        organization: { kind: 'found', pendingCount: 0 },
      },
    );
    expect(atLimit.ok && atLimit.value.code).toBe('9999-9999');
  });

  it('refuses once the organization has the most requests waiting', () => {
    const deps = someDeps();
    const orgId = OrgId.generate(deps.ids);
    expect(
      requestPairing(deps, {
        orgId,
        name: aName(),
        engines: defaultRunnerEngines,
        organization: { kind: 'found', pendingCount: maxPendingPairings - 1 },
      }).ok,
    ).toBe(true);
    expect(
      requestPairing(deps, {
        orgId,
        name: aName(),
        engines: defaultRunnerEngines,
        organization: { kind: 'found', pendingCount: maxPendingPairings },
      }),
    ).toEqual({
      ok: false,
      error: {
        code: 'TooManyPairingRequests',
        message: 'Too many requests to pair a runner. Wait a few minutes, then try again.',
      },
    });
    expect(maxPendingPairings).toBe(20);
  });
});

describe('requestPairing for an organization that does not exist', () => {
  it('refuses, so a runner with a mistyped ID does not wait for nothing', () => {
    const deps = someDeps();
    expect(
      requestPairing(deps, {
        orgId: OrgId.generate(deps.ids),
        name: aName(),
        engines: defaultRunnerEngines,
        organization: { kind: 'missing' },
      }),
    ).toEqual({
      ok: false,
      error: {
        code: 'OrganizationNotFound',
        message: 'There is no organization with this ID. Check the ID the runner was started with.',
      },
    });
  });
});

describe('normalizePairingCode', () => {
  it('ignores case, spaces and hyphens', () => {
    for (const typed of ['KDPW-7QXM', 'kdpw7qxm', ' kdpw - 7qxm ', 'KDPW\t7QXM']) {
      expect(normalizePairingCode(typed)).toBe('KDPW7QXM');
    }
  });

  it('turns every code into its characters without the hyphen', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000 }), (seed) => {
        const { code } = aRequest(seed);
        expect(normalizePairingCode(code)).toBe(code.replace('-', ''));
        expect(normalizePairingCode(code.toLowerCase())).toBe(code.replace('-', ''));
      }),
      { numRuns: 50 },
    );
  });
});

describe('approvePairing', () => {
  it('approves a pending request whose code matches, until the last millisecond', () => {
    const { pairing, approver } = aRequest();
    const now = pairing.expiresAtEpochMs - 1;
    expect(approvePairing(pairing, now, { approvedBy: approver, codeMatches: true })).toEqual({
      ok: true,
      value: {
        status: 'approved',
        id: pairing.id,
        orgId: pairing.orgId,
        name: pairing.name,
        requestedAtEpochMs: pairing.requestedAtEpochMs,
        expiresAtEpochMs: pairing.expiresAtEpochMs,
        approvedBy: approver,
        approvedAtEpochMs: now,
        engines: ['sim'],
      },
    });
  });

  it('refuses a wrong code, saying how many tries are left', () => {
    const { pairing, approver } = aRequest();
    for (let failed = 0; failed < maxPairingCodeAttempts; failed += 1) {
      expect(
        approvePairing({ ...pairing, failedCodeAttempts: failed }, startEpochMs, {
          approvedBy: approver,
          codeMatches: false,
        }),
      ).toEqual({
        ok: false,
        error: {
          code: 'PairingCodeMismatch',
          message: 'That is not the code in the runner’s log.',
          attemptsLeft: maxPairingCodeAttempts - failed - 1,
        },
      });
    }
  });

  it('refuses even the right code after 5 wrong ones', () => {
    const { pairing, approver } = aRequest();
    expect(maxPairingCodeAttempts).toBe(5);
    expect(
      approvePairing({ ...pairing, failedCodeAttempts: 5 }, startEpochMs, {
        approvedBy: approver,
        codeMatches: true,
      }),
    ).toEqual({
      ok: false,
      error: {
        code: 'PairingLocked',
        message:
          'Too many wrong codes were typed for this runner. Start the runner again to pair it.',
      },
    });
  });

  it('refuses once the request expires', () => {
    const { pairing, approver } = aRequest();
    expect(
      approvePairing(pairing, pairing.expiresAtEpochMs, {
        approvedBy: approver,
        codeMatches: true,
      }),
    ).toEqual({
      ok: false,
      error: {
        code: 'PairingExpired',
        message: 'The request to pair this runner has expired. Start the runner again to pair it.',
      },
    });
  });

  it('refuses an unknown, approved or claimed request, whatever the code', () => {
    const { pairing, approver, deps } = aRequest();
    const input = { approvedBy: approver, codeMatches: true };
    expect(approvePairing(undefined, startEpochMs, input)).toEqual({
      ok: false,
      error: { code: 'PairingNotFound', message: 'There is no such request to pair a runner.' },
    });
    const once = approved(pairing, approver);
    expect(approvePairing(once, startEpochMs, input)).toEqual({
      ok: false,
      error: { code: 'PairingAlreadyApproved', message: 'This runner was approved already.' },
    });
    expect(
      approvePairing(claimed(once, RunnerId.generate(deps.ids)), startEpochMs, input),
    ).toMatchObject({ ok: false, error: { code: 'PairingAlreadyClaimed' } });
  });
});

describe('explainUnclaimed', () => {
  it('tells a runner to keep waiting while its request is pending or approved', () => {
    const { pairing, approver } = aRequest();
    const last = pairing.expiresAtEpochMs - 1;
    expect(explainUnclaimed(pairing, last)).toEqual({ ok: true, value: 'waiting' });
    expect(explainUnclaimed(approved(pairing, approver), last)).toEqual({
      ok: true,
      value: 'waiting',
    });
  });

  it('refuses an unknown, expired or claimed request', () => {
    const { pairing, approver, deps } = aRequest();
    expect(explainUnclaimed(undefined, startEpochMs)).toMatchObject({
      ok: false,
      error: { code: 'PairingNotFound' },
    });
    expect(explainUnclaimed(pairing, pairing.expiresAtEpochMs)).toMatchObject({
      ok: false,
      error: { code: 'PairingExpired' },
    });
    const done = claimed(approved(pairing, approver), RunnerId.generate(deps.ids));
    expect(explainUnclaimed(done, startEpochMs)).toEqual({
      ok: false,
      error: {
        code: 'PairingAlreadyClaimed',
        message: 'This runner already received its credential. Start the runner again to pair it.',
      },
    });
  });
});

describe('isAwaitingApproval', () => {
  it('holds for an unexpired pending request that can still be approved', () => {
    const { pairing, approver } = aRequest();
    expect(isAwaitingApproval(pairing, pairing.expiresAtEpochMs - 1)).toBe(true);
    expect(isAwaitingApproval(pairing, pairing.expiresAtEpochMs)).toBe(false);
    expect(isAwaitingApproval({ ...pairing, failedCodeAttempts: 4 }, startEpochMs)).toBe(true);
    expect(isAwaitingApproval({ ...pairing, failedCodeAttempts: 5 }, startEpochMs)).toBe(false);
    expect(isAwaitingApproval(approved(pairing, approver), startEpochMs)).toBe(false);
  });

  it('counts the tries left, never below 0', () => {
    const { pairing } = aRequest();
    expect(attemptsLeft(pairing)).toBe(5);
    expect(attemptsLeft({ ...pairing, failedCodeAttempts: 7 })).toBe(0);
  });
});
