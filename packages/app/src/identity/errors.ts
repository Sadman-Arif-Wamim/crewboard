import type { DomainError } from '@crewboard/kernel';

/** The request carries no session that still signs someone in. */
export type Unauthenticated = DomainError<'Unauthenticated'>;

/** The signed-in person is not a member of the organization the request selected. */
export type NotAMember = DomainError<'NotAMember'>;

/**
 * The passkey is already registered, so this sign-up or added passkey already happened, for
 * example in an earlier attempt whose response was lost. The client signs in instead.
 */
export type PasskeyAlreadyRegistered = DomainError<'PasskeyAlreadyRegistered'>;

/** The authenticator's registration did not verify: wrong origin, no user verification, and so on. */
export type PasskeyRejected = DomainError<'PasskeyRejected'>;

/**
 * Signing in failed. One answer whether the passkey is unknown or its signature is wrong, so a
 * failed sign-in never says which accounts or passkeys exist.
 */
export type SignInFailed = DomainError<'SignInFailed'>;

export const unauthenticated: Unauthenticated = {
  code: 'Unauthenticated',
  message: 'Sign in to continue.',
};

export const notAMember: NotAMember = {
  code: 'NotAMember',
  message: 'You are not a member of this organization.',
};

export const passkeyAlreadyRegistered: PasskeyAlreadyRegistered = {
  code: 'PasskeyAlreadyRegistered',
  message: 'This passkey is already registered. Sign in with it instead.',
};

export const signInFailed: SignInFailed = {
  code: 'SignInFailed',
  message: 'Signing in with this passkey failed. Try again, or use another passkey.',
};
