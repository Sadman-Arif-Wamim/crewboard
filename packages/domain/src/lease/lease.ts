import {
  LeaseId,
  assertNever,
  err,
  ok,
  type Brand,
  type Clock,
  type IdGenerator,
  type Result,
  type RunnerId,
} from '@crewboard/kernel';
import type {
  InvalidFencingToken,
  InvalidLeaseDuration,
  LeaseExpired,
  LeaseHeld,
  LeaseNotDue,
  LeaseNotHeld,
  StaleLease,
} from './errors.ts';

/**
 * A number that only ever goes up for a stage: each grant of the stage's lease takes the next
 * one, so a write carrying an older token is known to come from a lease that was taken over
 * (ADR 0008).
 */
export type FencingToken = Brand<number, 'FencingToken'>;

/** The token of a stage that was never leased; the first grant takes 1. */
// Safe: 0 is a whole number, 0 or more.
export const noFencingToken = 0 as FencingToken;

/** Parses a fencing token from untrusted input, such as a runner's request. */
export function parseFencingToken(input: unknown): Result<FencingToken, InvalidFencingToken> {
  if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0) {
    // Safe: checked just above.
    return ok(input as FencingToken);
  }
  return err({
    code: 'InvalidFencingToken',
    message: 'A fencing token must be a whole number, 0 or more.',
  });
}

/** How long a grant or renewal lasts. */
export type LeaseDurationMs = Brand<number, 'LeaseDurationMs'>;
export const minLeaseDurationMs = 1_000;
export const maxLeaseDurationMs = 3_600_000;

/** Parses a lease duration, such as one read from configuration. */
export function parseLeaseDuration(input: unknown): Result<LeaseDurationMs, InvalidLeaseDuration> {
  if (
    typeof input === 'number' &&
    Number.isInteger(input) &&
    input >= minLeaseDurationMs &&
    input <= maxLeaseDurationMs
  ) {
    // Safe: checked just above.
    return ok(input as LeaseDurationMs);
  }
  return err({
    code: 'InvalidLeaseDuration',
    message: `A lease lasts a whole number of milliseconds from ${String(minLeaseDurationMs)} to ${String(maxLeaseDurationMs)}.`,
  });
}

/** Nobody holds the stage. The token is the last one granted, so the next grant goes above it. */
export interface AvailableLease {
  readonly status: 'available';
  readonly fencingToken: FencingToken;
}

/** A runner holds the stage until `expiresAtEpochMs`, by the server's clock. */
export interface HeldLease {
  readonly status: 'held';
  readonly leaseId: LeaseId;
  readonly holder: RunnerId;
  readonly fencingToken: FencingToken;
  readonly expiresAtEpochMs: number;
}

/** The holder's time ran out before it released the stage; anyone may be granted it now. */
export interface ExpiredLease {
  readonly status: 'expired';
  readonly leaseId: LeaseId;
  readonly holder: RunnerId;
  readonly fencingToken: FencingToken;
  readonly expiresAtEpochMs: number;
}

/** The lease on one pipeline stage. */
export type StageLease = AvailableLease | HeldLease | ExpiredLease;

/** A stage that was never leased. */
export function unleasedStage(): AvailableLease {
  return { status: 'available', fencingToken: noFencingToken };
}

/** What a runner presents to show it holds the stage. */
export interface LeaseClaim {
  readonly holder: RunnerId;
  readonly fencingToken: FencingToken;
}

/** The ports granting uses: the server's clock and new identifiers, never read directly. */
export interface LeaseDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
}

/** True once the server's clock reaches the lease's expiry: the lease covers times before it. */
function isPastExpiry(lease: HeldLease, clock: Clock): boolean {
  return clock.nowEpochMs() >= lease.expiresAtEpochMs;
}

function nextFencingToken(token: FencingToken): FencingToken {
  if (token >= Number.MAX_SAFE_INTEGER) {
    throw new Error('The stage has used every fencing token.');
  }
  // Safe: one more than a token below the largest safe integer is a token.
  return (token + 1) as FencingToken;
}

/**
 * Grants the stage to `holder` for `durationMs`, with the next fencing token. Allowed when
 * nobody holds the stage or the holder's time is up, even if it was not yet marked expired;
 * granting always takes a new token, also to the runner that held the stage before.
 */
export function grantLease(
  lease: StageLease,
  deps: LeaseDeps,
  input: { readonly holder: RunnerId; readonly durationMs: LeaseDurationMs },
): Result<HeldLease, LeaseHeld> {
  if (lease.status === 'held' && !isPastExpiry(lease, deps.clock)) {
    return err({
      code: 'LeaseHeld',
      message: 'Another lease on the stage has not run out.',
      holder: lease.holder,
      expiresAtEpochMs: lease.expiresAtEpochMs,
    });
  }
  return ok({
    status: 'held',
    leaseId: LeaseId.generate(deps.ids),
    holder: input.holder,
    fencingToken: nextFencingToken(lease.fencingToken),
    expiresAtEpochMs: deps.clock.nowEpochMs() + input.durationMs,
  });
}

/**
 * Accepts a runner's write (progress, artifacts, completion) only from the stage's current
 * holder, with the current fencing token, while its lease has not run out by the server's clock.
 * Any older token, or any other runner, is refused with `StaleLease`.
 */
export function checkRunnerWrite(
  lease: StageLease,
  clock: Clock,
  claim: LeaseClaim,
): Result<HeldLease, StaleLease | LeaseExpired> {
  const isCurrentHolder =
    lease.status !== 'available' &&
    lease.holder === claim.holder &&
    lease.fencingToken === claim.fencingToken;
  if (!isCurrentHolder) {
    return err({
      code: 'StaleLease',
      message: 'The write does not come from the current holder of the stage’s lease.',
      presentedFencingToken: claim.fencingToken,
      currentFencingToken: lease.fencingToken,
    });
  }
  if (lease.status === 'expired' || isPastExpiry(lease, clock)) {
    return err({
      code: 'LeaseExpired',
      message: 'The lease on the stage has run out.',
      expiresAtEpochMs: lease.expiresAtEpochMs,
    });
  }
  return ok(lease);
}

/** Moves the holder's expiry to `durationMs` from now. Only the current, unexpired holder may. */
export function renewLease(
  lease: StageLease,
  clock: Clock,
  input: LeaseClaim & { readonly durationMs: LeaseDurationMs },
): Result<HeldLease, StaleLease | LeaseExpired> {
  const held = checkRunnerWrite(lease, clock, input);
  if (!held.ok) {
    return held;
  }
  return ok({ ...held.value, expiresAtEpochMs: clock.nowEpochMs() + input.durationMs });
}

/**
 * Gives the stage up. Only the current, unexpired holder may. The stage keeps its fencing token,
 * so the next grant still takes a higher one.
 */
export function releaseLease(
  lease: StageLease,
  clock: Clock,
  claim: LeaseClaim,
): Result<AvailableLease, StaleLease | LeaseExpired> {
  const held = checkRunnerWrite(lease, clock, claim);
  if (!held.ok) {
    return held;
  }
  return ok({ status: 'available', fencingToken: held.value.fencingToken });
}

/** Marks a held lease expired once the server's clock reaches its expiry. */
export function expireLease(
  lease: StageLease,
  clock: Clock,
): Result<ExpiredLease, LeaseNotHeld | LeaseNotDue> {
  switch (lease.status) {
    case 'available':
    case 'expired':
      return err({ code: 'LeaseNotHeld', message: 'Nobody holds the stage.' });
    case 'held':
      if (!isPastExpiry(lease, clock)) {
        return err({
          code: 'LeaseNotDue',
          message: 'The lease on the stage has not run out yet.',
          expiresAtEpochMs: lease.expiresAtEpochMs,
        });
      }
      return ok({ ...lease, status: 'expired' });
    default:
      return assertNever(lease);
  }
}
