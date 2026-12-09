import {
  acceptChallenge,
  decidePasskeyRemoval,
  issueChallenge,
  newPasskey,
  type Challenge,
  type ChallengeInvalid,
  type LastPasskey,
  type Passkey,
  type PasskeyNotFound,
} from '@crewboard/domain';
import {
  err,
  ok,
  type CancellationSignal,
  type ChallengeId,
  type PasskeyId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import {
  passkeyAlreadyRegistered,
  type PasskeyAlreadyRegistered,
  type PasskeyRejected,
} from './errors.ts';
import type {
  CoreDeps,
  CredentialResponse,
  IdentityStore,
  PasskeyVerifier,
  Person,
  SignedInStore,
} from './ports.ts';

export interface PasskeyDeps<Registration extends CredentialResponse> extends CoreDeps {
  readonly store: SignedInStore;
  readonly verifier: PasskeyVerifier<Registration, CredentialResponse>;
  readonly tracer: Tracer;
}

/** The person's passkeys, oldest first. */
export function listPasskeys(
  deps: { readonly store: IdentityStore; readonly tracer: Tracer },
  userId: UserId,
  signal: CancellationSignal,
): Promise<readonly Passkey[]> {
  return inUseCaseSpan(deps.tracer, 'listPasskeys', async () => {
    return deps.store.passkeysOf(userId, signal);
  });
}

/** What the browser needs to create another passkey for a signed-in person. */
export interface AddPasskeyStarted {
  readonly challenge: Challenge;
  readonly person: Person;
  /** The person's passkeys, so an authenticator that already holds one is not registered twice. */
  readonly existing: readonly Passkey[];
}

/** Starts adding a passkey. The challenge is bound to the signed-in person. */
export function beginAddPasskey(
  deps: Omit<PasskeyDeps<CredentialResponse>, 'verifier'>,
  userId: UserId,
): Promise<AddPasskeyStarted> {
  return inUseCaseSpan(deps.tracer, 'beginAddPasskey', async () => {
    const person = await deps.store.findPerson(userId);
    if (person === undefined) {
      throw new Error('A signed-in person does not exist.');
    }
    const existing = await deps.store.lockPasskeysOf(userId);
    const challenge = issueChallenge(deps, { kind: 'add-passkey', userId });
    await deps.store.saveChallenge(challenge);
    return { challenge, person, existing };
  });
}

/** Completes adding a passkey for the signed-in person who started it. */
export function completeAddPasskey<Registration extends CredentialResponse>(
  deps: PasskeyDeps<Registration>,
  input: {
    readonly userId: UserId;
    readonly challengeId: ChallengeId;
    readonly registration: Registration;
  },
): Promise<Result<Passkey, ChallengeInvalid | PasskeyAlreadyRegistered | PasskeyRejected>> {
  return inUseCaseSpan(deps.tracer, 'completeAddPasskey', async () => {
    const challenge = acceptChallenge(
      await deps.store.takeChallenge(input.challengeId),
      { kind: 'add-passkey', userId: input.userId },
      deps.clock.nowEpochMs(),
    );
    if (!challenge.ok) {
      return challenge;
    }
    const credential = await deps.verifier.verifyRegistration(input.registration, challenge.value);
    if (!credential.ok) {
      return credential;
    }
    const passkey = newPasskey(deps, input.userId, credential.value);
    const added = await deps.store.addPasskey(passkey);
    return added.ok ? ok(passkey) : err(passkeyAlreadyRegistered);
  });
}

/**
 * Removes one of the signed-in person's passkeys, unless it is their last, and ends every
 * session it signed in. Their passkeys stay locked until the transaction ends, so two removals
 * at once can never remove the last two.
 */
export function removePasskey(
  deps: Pick<PasskeyDeps<CredentialResponse>, 'clock' | 'store' | 'tracer'>,
  input: { readonly userId: UserId; readonly passkeyId: PasskeyId },
): Promise<Result<void, PasskeyNotFound | LastPasskey>> {
  return inUseCaseSpan(deps.tracer, 'removePasskey', async () => {
    const decision = decidePasskeyRemoval(
      await deps.store.lockPasskeysOf(input.userId),
      input.passkeyId,
    );
    if (!decision.ok) {
      return decision;
    }
    await deps.store.removePasskey(decision.value, deps.clock.nowEpochMs());
    return ok(undefined);
  });
}
