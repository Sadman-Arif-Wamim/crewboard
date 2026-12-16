import type { DomainError } from '@crewboard/kernel';

/** A runner's name is 1 to 64 characters, without control characters or ones that reorder text. */
export type InvalidRunnerName = DomainError<'InvalidRunnerName'>;

/**
 * Too many requests to pair: from one client in a short time, or pending at once in the
 * organization (HTTP 429).
 */
export type TooManyPairingRequests = DomainError<'TooManyPairingRequests'>;

/** A runner asked to pair with an organization that does not exist. */
export type OrganizationNotFound = DomainError<'OrganizationNotFound'>;

/** No pairing request with this ID, or the poll secret does not match it. */
export type PairingNotFound = DomainError<'PairingNotFound'>;

/** The pairing request ran out before it was approved and claimed. */
export type PairingExpired = DomainError<'PairingExpired'>;

/** The pairing request was approved already. */
export type PairingAlreadyApproved = DomainError<'PairingAlreadyApproved'>;

/** The runner already claimed its credential; it is never handed out twice. */
export type PairingAlreadyClaimed = DomainError<'PairingAlreadyClaimed'>;

/** The typed code is not the one in the runner's log. */
export interface PairingCodeMismatch extends DomainError<'PairingCodeMismatch'> {
  /** Wrong codes the request still takes before it can no longer be approved. */
  readonly attemptsLeft: number;
}

/** Too many wrong codes were typed for the request; it can no longer be approved. */
export type PairingLocked = DomainError<'PairingLocked'>;

/** The organization has no runner with this ID, or it was revoked. */
export type RunnerNotFound = DomainError<'RunnerNotFound'>;

/** The request carries no runner credential that is valid for the organization. */
export type RunnerUnauthenticated = DomainError<'RunnerUnauthenticated'>;
