import type { DomainError, PasskeyId } from '@crewboard/kernel';

/** Which name was refused. */
export type NameField =
  'displayName' | 'organizationName' | 'projectName' | 'ticketTitle' | 'briefTitle';

/** A name that is blank, too long or holds control characters. */
export interface InvalidName extends DomainError<'InvalidName'> {
  readonly field: NameField;
}

/** Why a challenge cannot complete the ceremony it was sent with. */
export type ChallengeRejection =
  /** No such challenge: it never existed, or it was already used. */
  | 'unknown'
  /** It is older than five minutes. */
  | 'expired'
  /** It was issued for another ceremony, or for another person. */
  | 'wrong-ceremony';

/** The challenge sent back cannot complete this ceremony. The client starts again. */
export interface ChallengeInvalid extends DomainError<'ChallengeInvalid'> {
  readonly reason: ChallengeRejection;
}

/** The person has no passkey with this ID. */
export interface PasskeyNotFound extends DomainError<'PasskeyNotFound'> {
  readonly passkeyId: PasskeyId;
}

/** Only an admin of the organization may do this (ADR 0041). */
export type AdminRequired = DomainError<'AdminRequired'>;

/** The organization has no member with this ID. */
export type MemberNotFound = DomainError<'MemberNotFound'>;

/** The change would leave the organization without an admin. */
export type LastAdmin = DomainError<'LastAdmin'>;

/** Removing this passkey would leave the person no way to sign in. */
export interface LastPasskey extends DomainError<'LastPasskey'> {
  readonly passkeyId: PasskeyId;
}
