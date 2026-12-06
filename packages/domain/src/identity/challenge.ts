import {
  ChallengeId,
  err,
  ok,
  type Clock,
  type IdGenerator,
  type Random,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type { ChallengeInvalid, ChallengeRejection } from './errors.ts';
import type { DisplayName } from './names.ts';
import { randomBytes } from './random-bytes.ts';

/** How long a challenge stays usable. */
export const challengeLifetimeMs = 5 * 60_000;

/** Bytes of randomness in each challenge. */
export const challengeLength = 32;

/**
 * The ceremony a challenge was issued for, and whom it is bound to. A challenge completes only
 * the ceremony it names, so one issued for signing in can never register a passkey.
 */
export type Ceremony =
  /** Registers the first passkey of a new person, whose ID the authenticator stores. */
  | { readonly kind: 'sign-up'; readonly userId: UserId; readonly displayName: DisplayName }
  /** Signs in with any passkey: the person is not known until the passkey says who they are. */
  | { readonly kind: 'sign-in' }
  /** Registers another passkey for a person who is already signed in. */
  | { readonly kind: 'add-passkey'; readonly userId: UserId };

export type CeremonyKind = Ceremony['kind'];

/** A random value an authenticator signs, usable once and for five minutes. */
export interface Challenge<C extends Ceremony = Ceremony> {
  readonly id: ChallengeId;
  readonly bytes: Uint8Array;
  readonly ceremony: C;
  readonly expiresAtEpochMs: number;
}

/** What the request completing a ceremony expects its challenge to be bound to. */
export type ExpectedCeremony =
  | { readonly kind: 'sign-up' }
  | { readonly kind: 'sign-in' }
  | { readonly kind: 'add-passkey'; readonly userId: UserId };

export interface ChallengeDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly random: Random;
}

/** Issues a new challenge for `ceremony`. */
export function issueChallenge<C extends Ceremony>(deps: ChallengeDeps, ceremony: C): Challenge<C> {
  return {
    id: ChallengeId.generate(deps.ids),
    bytes: randomBytes(deps.random, challengeLength),
    ceremony,
    expiresAtEpochMs: deps.clock.nowEpochMs() + challengeLifetimeMs,
  };
}

function rejected(reason: ChallengeRejection): ChallengeInvalid {
  const messages: Readonly<Record<ChallengeRejection, string>> = {
    unknown: 'The challenge is unknown or was already used. Start again.',
    expired: 'The challenge has expired. Start again.',
    'wrong-ceremony': 'The challenge was issued for something else. Start again.',
  };
  return { code: 'ChallengeInvalid', message: messages[reason], reason };
}

/** An add-passkey challenge belongs to the person it was issued to; the others to nobody yet. */
function isBoundToCaller(ceremony: Ceremony, expected: ExpectedCeremony): boolean {
  return expected.kind !== 'add-passkey' || ceremony.kind !== 'add-passkey'
    ? true
    : ceremony.userId === expected.userId;
}

function hasKind<K extends CeremonyKind>(
  challenge: Challenge,
  kind: K,
): challenge is Challenge<Extract<Ceremony, { readonly kind: K }>> {
  return challenge.ceremony.kind === kind;
}

/**
 * Accepts a challenge, already taken from storage so it can never be used again, for the
 * ceremony the request completes. `undefined` means storage had no such challenge.
 */
export function acceptChallenge<K extends CeremonyKind>(
  challenge: Challenge | undefined,
  expected: ExpectedCeremony & { readonly kind: K },
  nowEpochMs: number,
): Result<Challenge<Extract<Ceremony, { readonly kind: K }>>, ChallengeInvalid> {
  if (challenge === undefined) {
    return err(rejected('unknown'));
  }
  if (nowEpochMs >= challenge.expiresAtEpochMs) {
    return err(rejected('expired'));
  }
  const kind: K = expected.kind;
  if (!hasKind(challenge, kind) || !isBoundToCaller(challenge.ceremony, expected)) {
    return err(rejected('wrong-ceremony'));
  }
  return ok(challenge);
}
