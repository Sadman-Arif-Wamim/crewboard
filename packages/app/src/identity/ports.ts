import type {
  Challenge,
  DisplayName,
  MembershipRole,
  OrganizationName,
  Passkey,
  RegisteredCredential,
  Session,
  SignUpDecision,
  StartedSession,
} from '@crewboard/domain';
import type {
  CancellationSignal,
  ChallengeId,
  Clock,
  IdGenerator,
  OrgId,
  Random,
  Result,
  SessionId,
  UserId,
} from '@crewboard/kernel';
import type { PasskeyAlreadyRegistered, PasskeyRejected } from './errors.ts';

/** A person, as the identity use cases show them. */
export interface Person {
  readonly id: UserId;
  readonly displayName: DisplayName;
}

/** One organization a person belongs to, and their role in it. */
export interface OrganizationMembership {
  readonly orgId: OrgId;
  readonly name: OrganizationName;
  readonly role: MembershipRole;
}

/** What every response from an authenticator carries: the ID of the credential it used. */
export interface CredentialResponse {
  readonly credentialId: Uint8Array;
}

/**
 * Checks what authenticators send back, with a maintained WebAuthn library. `Registration` and
 * `Assertion` are the responses as the HTTP layer parsed them; only the verifier reads inside.
 * Both checks require user verification.
 */
export interface PasskeyVerifier<
  Registration extends CredentialResponse,
  Assertion extends CredentialResponse,
> {
  verifyRegistration(
    registration: Registration,
    challenge: Challenge,
  ): Promise<Result<RegisteredCredential, PasskeyRejected>>;
  /** Resolves with the authenticator's new signature counter, or why the assertion failed. */
  verifyAssertion(
    assertion: Assertion,
    challenge: Challenge,
    passkey: Passkey,
  ): Promise<Result<{ readonly signCount: number }, PasskeyRejected>>;
}

/** Challenges, each usable once. */
export interface ChallengeStore {
  saveChallenge(challenge: Challenge): Promise<void>;
  /** Removes the challenge and returns it, so it can never be used again; `undefined` if absent. */
  takeChallenge(id: ChallengeId): Promise<Challenge | undefined>;
}

/**
 * Storage for signing up, signing in and finding out who sent a request. Each operation takes the
 * caller's signal, usually the request's, and stops its queries when it aborts.
 */
export interface IdentityStore {
  saveChallenge(challenge: Challenge, signal: CancellationSignal): Promise<void>;
  /** Removes the challenge and returns it, so it can never be used again; `undefined` if absent. */
  takeChallenge(id: ChallengeId, signal: CancellationSignal): Promise<Challenge | undefined>;
  /**
   * Writes everything sign-up decided, its events and its first session, in one transaction.
   * Refuses, writing nothing, if the passkey is already registered to anyone.
   */
  signUp(
    decision: SignUpDecision,
    started: StartedSession,
    traceId: string,
    signal: CancellationSignal,
  ): Promise<Result<void, PasskeyAlreadyRegistered>>;
  findPasskey(credentialId: Uint8Array, signal: CancellationSignal): Promise<Passkey | undefined>;
  /** Stores the passkey's new counter and when it was used, and starts the session, together. */
  recordSignIn(
    input: {
      readonly passkey: Passkey;
      readonly signCount: number;
      readonly started: StartedSession;
    },
    signal: CancellationSignal,
  ): Promise<void>;
  /** The session the token belongs to, unless it was revoked. Only the token's hash is stored. */
  findSession(token: Uint8Array, signal: CancellationSignal): Promise<Session | undefined>;
  recordActivity(
    sessionId: SessionId,
    atEpochMs: number,
    signal: CancellationSignal,
  ): Promise<void>;
  roleOf(
    orgId: OrgId,
    userId: UserId,
    signal: CancellationSignal,
  ): Promise<MembershipRole | undefined>;
  findPerson(userId: UserId, signal: CancellationSignal): Promise<Person | undefined>;
  organizationsOf(
    userId: UserId,
    signal: CancellationSignal,
  ): Promise<readonly OrganizationMembership[]>;
  passkeysOf(userId: UserId, signal: CancellationSignal): Promise<readonly Passkey[]>;
  /** Revokes the session the token belongs to, if it is still active. */
  revokeSession(token: Uint8Array, atEpochMs: number, signal: CancellationSignal): Promise<void>;
}

/**
 * Storage for a signed-in person's own writes, inside the transaction that also records the
 * request's idempotency key, so the change and its stored response commit together. It takes no
 * signal: the transaction already ends when the request's signal aborts.
 */
export interface SignedInStore extends ChallengeStore {
  findPerson(userId: UserId): Promise<Person | undefined>;
  /** Every passkey of the person, locked until the transaction ends. */
  lockPasskeysOf(userId: UserId): Promise<readonly Passkey[]>;
  /** Refuses, writing nothing, if the passkey is already registered to anyone. */
  addPasskey(passkey: Passkey): Promise<Result<void, PasskeyAlreadyRegistered>>;
  /** Removes the passkey and revokes every session it signed in. */
  removePasskey(passkey: Passkey, atEpochMs: number): Promise<void>;
}

/** Time, identifiers and randomness, never read directly (architecture rule 9). */
export interface CoreDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly random: Random;
}
