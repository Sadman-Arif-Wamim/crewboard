import { LeaseId, RunnerId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import {
  checkRunnerWrite,
  expireLease,
  grantLease,
  maxLeaseDurationMs,
  minLeaseDurationMs,
  noFencingToken,
  parseFencingToken,
  parseLeaseDuration,
  releaseLease,
  renewLease,
  unleasedStage,
  type FencingToken,
  type HeldLease,
  type LeaseDurationMs,
  type StageLease,
} from './lease.ts';

const startEpochMs = 1_800_000_000_000;

function aSetup() {
  const clock = createManualClock({ startEpochMs });
  const ids = createSeededIdGenerator(clock, createSeededRandom(7));
  return { clock, ids, deps: { clock, ids } };
}

const { ids: runnerIds } = aSetup();
const alice = RunnerId.generate(runnerIds);
const bob = RunnerId.generate(runnerIds);

function duration(ms: number): LeaseDurationMs {
  const parsed = parseLeaseDuration(ms);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

function token(value: number): FencingToken {
  const parsed = parseFencingToken(value);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

const thirtySeconds = duration(30_000);

function valueOf<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a success.');
  }
  return result.value;
}

/** Alice holds a fresh stage for 30 seconds, from the start. */
function aliceHolds() {
  const setup = aSetup();
  const held = valueOf(
    grantLease(unleasedStage(), setup.deps, { holder: alice, durationMs: thirtySeconds }),
  );
  return { ...setup, held };
}

describe('parseFencingToken', () => {
  it('accepts whole numbers from 0 to the largest safe integer', () => {
    for (const value of [0, 1, 42, Number.MAX_SAFE_INTEGER]) {
      expect(parseFencingToken(value)).toEqual({ ok: true, value });
    }
  });

  it('refuses anything else', () => {
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, '3', null]) {
      expect(parseFencingToken(value)).toEqual({
        ok: false,
        error: {
          code: 'InvalidFencingToken',
          message: 'A fencing token must be a whole number, 0 or more.',
        },
      });
    }
  });
});

describe('parseLeaseDuration', () => {
  it('accepts whole milliseconds from 1 second to 1 hour', () => {
    for (const value of [minLeaseDurationMs, 30_000, maxLeaseDurationMs]) {
      expect(parseLeaseDuration(value)).toEqual({ ok: true, value });
    }
  });

  it('refuses anything else', () => {
    for (const value of [minLeaseDurationMs - 1, maxLeaseDurationMs + 1, 1_000.5, '30000']) {
      expect(parseLeaseDuration(value)).toEqual({
        ok: false,
        error: {
          code: 'InvalidLeaseDuration',
          message: 'A lease lasts a whole number of milliseconds from 1000 to 3600000.',
        },
      });
    }
  });
});

describe('grantLease', () => {
  it('grants a stage that was never leased with token 1, until now plus the duration', () => {
    const { held } = aliceHolds();
    expect(held).toEqual({
      status: 'held',
      leaseId: held.leaseId,
      holder: alice,
      fencingToken: 1,
      expiresAtEpochMs: startEpochMs + 30_000,
    });
    expect(LeaseId.parse(held.leaseId).ok).toBe(true);
    expect(unleasedStage()).toEqual({ status: 'available', fencingToken: noFencingToken });
    expect(noFencingToken).toBe(0);
  });

  it('refuses while another lease has not run out, up to the last millisecond', () => {
    const { held, clock, deps } = aliceHolds();
    clock.advanceMs(29_999);
    expect(grantLease(held, deps, { holder: bob, durationMs: thirtySeconds })).toEqual({
      ok: false,
      error: {
        code: 'LeaseHeld',
        message: 'Another lease on the stage has not run out.',
        holder: alice,
        expiresAtEpochMs: startEpochMs + 30_000,
      },
    });
  });

  it('grants once the clock reaches the expiry, with the next token, even if not marked expired', () => {
    const { held, clock, deps } = aliceHolds();
    clock.advanceMs(30_000);
    const granted = valueOf(grantLease(held, deps, { holder: bob, durationMs: thirtySeconds }));
    expect(granted).toMatchObject({
      holder: bob,
      fencingToken: 2,
      expiresAtEpochMs: startEpochMs + 60_000,
    });
    expect(granted.leaseId).not.toBe(held.leaseId);
  });

  it('grants an expired or released stage with the next token, also to its last holder', () => {
    const { held, clock, deps } = aliceHolds();
    const released = valueOf(releaseLease(held, clock, { holder: alice, fencingToken: token(1) }));
    const again = valueOf(grantLease(released, deps, { holder: alice, durationMs: thirtySeconds }));
    expect(again.fencingToken).toBe(2);
    clock.advanceMs(30_000);
    const expired = valueOf(expireLease(again, clock));
    expect(
      valueOf(grantLease(expired, deps, { holder: alice, durationMs: thirtySeconds })),
    ).toMatchObject({ fencingToken: 3, expiresAtEpochMs: startEpochMs + 60_000 });
  });

  it('throws rather than reuse a token once every safe integer is used', () => {
    const { deps } = aSetup();
    const last: StageLease = { status: 'available', fencingToken: token(Number.MAX_SAFE_INTEGER) };
    expect(() => grantLease(last, deps, { holder: alice, durationMs: thirtySeconds })).toThrow(
      'The stage has used every fencing token.',
    );
    const almost: StageLease = {
      status: 'available',
      fencingToken: token(Number.MAX_SAFE_INTEGER - 1),
    };
    expect(
      valueOf(grantLease(almost, deps, { holder: alice, durationMs: thirtySeconds })).fencingToken,
    ).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('checkRunnerWrite', () => {
  it('accepts the current holder with the current token until the last millisecond', () => {
    const { held, clock } = aliceHolds();
    clock.advanceMs(29_999);
    expect(checkRunnerWrite(held, clock, { holder: alice, fencingToken: token(1) })).toEqual({
      ok: true,
      value: held,
    });
  });

  it('refuses the holder once the clock reaches the expiry', () => {
    const { held, clock } = aliceHolds();
    clock.advanceMs(30_000);
    const expired = {
      ok: false,
      error: {
        code: 'LeaseExpired',
        message: 'The lease on the stage has run out.',
        expiresAtEpochMs: startEpochMs + 30_000,
      },
    };
    expect(checkRunnerWrite(held, clock, { holder: alice, fencingToken: token(1) })).toEqual(
      expired,
    );
    const marked = valueOf(expireLease(held, clock));
    // Even if the clock were set back, an expired lease stays expired.
    clock.setEpochMs(startEpochMs);
    expect(checkRunnerWrite(marked, clock, { holder: alice, fencingToken: token(1) })).toEqual(
      expired,
    );
  });

  it('refuses another runner, or another token, as stale', () => {
    const { held, clock } = aliceHolds();
    expect(checkRunnerWrite(held, clock, { holder: bob, fencingToken: token(1) })).toEqual({
      ok: false,
      error: {
        code: 'StaleLease',
        message: 'The write does not come from the current holder of the stage’s lease.',
        presentedFencingToken: 1,
        currentFencingToken: 1,
      },
    });
    for (const presented of [0, 2]) {
      expect(
        checkRunnerWrite(held, clock, { holder: alice, fencingToken: token(presented) }),
      ).toMatchObject({
        ok: false,
        error: {
          code: 'StaleLease',
          presentedFencingToken: presented,
          currentFencingToken: 1,
        },
      });
    }
  });

  it('refuses a runner whose lease was taken over, whatever its clock', () => {
    const { held, clock, deps } = aliceHolds();
    clock.advanceMs(30_000);
    const taken = valueOf(grantLease(held, deps, { holder: bob, durationMs: thirtySeconds }));
    expect(checkRunnerWrite(taken, clock, { holder: alice, fencingToken: token(1) })).toMatchObject(
      {
        ok: false,
        error: {
          code: 'StaleLease',
          presentedFencingToken: 1,
          currentFencingToken: 2,
        },
      },
    );
    expect(checkRunnerWrite(taken, clock, { holder: bob, fencingToken: token(2) }).ok).toBe(true);
  });

  it('refuses every write to a stage nobody holds', () => {
    const { held, clock } = aliceHolds();
    const released = valueOf(releaseLease(held, clock, { holder: alice, fencingToken: token(1) }));
    expect(
      checkRunnerWrite(released, clock, { holder: alice, fencingToken: token(1) }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'StaleLease',
        presentedFencingToken: 1,
        currentFencingToken: 1,
      },
    });
  });
});

describe('renewLease', () => {
  it('moves the expiry to the duration from now, keeping the lease and its token', () => {
    const { held, clock } = aliceHolds();
    clock.advanceMs(20_000);
    expect(
      renewLease(held, clock, {
        holder: alice,
        fencingToken: token(1),
        durationMs: duration(60_000),
      }),
    ).toEqual({ ok: true, value: { ...held, expiresAtEpochMs: startEpochMs + 80_000 } });
  });

  it('refuses a stale claim or a lease that has run out', () => {
    const { held, clock } = aliceHolds();
    expect(
      renewLease(held, clock, { holder: bob, fencingToken: token(1), durationMs: thirtySeconds }),
    ).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    clock.advanceMs(30_000);
    expect(
      renewLease(held, clock, { holder: alice, fencingToken: token(1), durationMs: thirtySeconds }),
    ).toMatchObject({ ok: false, error: { code: 'LeaseExpired' } });
  });
});

describe('releaseLease', () => {
  it('makes the stage available, keeping its token', () => {
    const { held, clock } = aliceHolds();
    expect(releaseLease(held, clock, { holder: alice, fencingToken: token(1) })).toEqual({
      ok: true,
      value: { status: 'available', fencingToken: 1 },
    });
  });

  it('refuses a stale claim or a lease that has run out', () => {
    const { held, clock } = aliceHolds();
    expect(releaseLease(held, clock, { holder: bob, fencingToken: token(1) })).toMatchObject({
      ok: false,
      error: { code: 'StaleLease' },
    });
    clock.advanceMs(30_000);
    expect(releaseLease(held, clock, { holder: alice, fencingToken: token(1) })).toMatchObject({
      ok: false,
      error: { code: 'LeaseExpired' },
    });
  });
});

describe('expireLease', () => {
  it('marks a held lease expired once the clock reaches its expiry', () => {
    const { held, clock } = aliceHolds();
    clock.advanceMs(30_000);
    expect(expireLease(held, clock)).toEqual({ ok: true, value: { ...held, status: 'expired' } });
  });

  it('refuses before the expiry', () => {
    const { held, clock } = aliceHolds();
    clock.advanceMs(29_999);
    expect(expireLease(held, clock)).toEqual({
      ok: false,
      error: {
        code: 'LeaseNotDue',
        message: 'The lease on the stage has not run out yet.',
        expiresAtEpochMs: startEpochMs + 30_000,
      },
    });
  });

  it('refuses a stage nobody holds', () => {
    const { held, clock } = aliceHolds();
    clock.advanceMs(30_000);
    const expired: HeldLease | StageLease = valueOf(expireLease(held, clock));
    const notHeld = {
      ok: false,
      error: { code: 'LeaseNotHeld', message: 'Nobody holds the stage.' },
    };
    expect(expireLease(unleasedStage(), clock)).toEqual(notHeld);
    expect(expireLease(expired, clock)).toEqual(notHeld);
  });
});
