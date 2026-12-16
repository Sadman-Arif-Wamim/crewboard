import type { DomainError, RunnerId } from '@crewboard/kernel';
import type { FencingToken } from './lease.ts';

/** A fencing token must be a whole number, 0 or more. */
export type InvalidFencingToken = DomainError<'InvalidFencingToken'>;

/** A lease lasts a whole number of milliseconds, within the limits. */
export type InvalidLeaseDuration = DomainError<'InvalidLeaseDuration'>;

/** Another runner holds the stage, and its lease has not run out. */
export interface LeaseHeld extends DomainError<'LeaseHeld'> {
  readonly holder: RunnerId;
  readonly expiresAtEpochMs: number;
}

/**
 * The write does not come from the stage's current holder with its current fencing token: it
 * comes from a runner whose lease was taken over, or from one that never held it (HTTP 409).
 */
export interface StaleLease extends DomainError<'StaleLease'> {
  readonly presentedFencingToken: FencingToken;
  readonly currentFencingToken: FencingToken;
}

/** The runner holds the current lease, but by the server's clock its time is up. */
export interface LeaseExpired extends DomainError<'LeaseExpired'> {
  readonly expiresAtEpochMs: number;
}

/** Nobody holds the stage, so there is no lease to expire. */
export type LeaseNotHeld = DomainError<'LeaseNotHeld'>;

/** The lease cannot expire yet: by the server's clock its time is not up. */
export interface LeaseNotDue extends DomainError<'LeaseNotDue'> {
  readonly expiresAtEpochMs: number;
}
