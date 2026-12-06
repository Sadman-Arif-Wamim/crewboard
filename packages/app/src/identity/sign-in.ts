import {
  acceptChallenge,
  issueChallenge,
  startSession,
  type Challenge,
  type ChallengeInvalid,
  type StartedSession,
} from '@crewboard/domain';
import { err, ok, type ChallengeId, type Result } from '@crewboard/kernel';
import { signInFailed, type SignInFailed } from './errors.ts';
import type {
  CoreDeps,
  CredentialResponse,
  IdentityStore,
  PasskeyVerifier,
  Person,
} from './ports.ts';

export interface SignInDeps<Assertion extends CredentialResponse> extends CoreDeps {
  readonly store: IdentityStore;
  readonly verifier: PasskeyVerifier<CredentialResponse, Assertion>;
}

/**
 * Starts a sign-in. It takes no user identifier: any passkey for this site may answer, and the
 * answer is the same whether or not an account exists.
 */
export async function beginSignIn(
  deps: Pick<SignInDeps<CredentialResponse>, 'clock' | 'ids' | 'random' | 'store'>,
): Promise<Challenge> {
  const challenge = issueChallenge(deps, { kind: 'sign-in' });
  await deps.store.saveChallenge(challenge);
  return challenge;
}

export interface SignedIn {
  readonly person: Person;
  readonly started: StartedSession;
}

/** Completes a sign-in with a passkey, starting a new session every time. */
export async function completeSignIn<Assertion extends CredentialResponse>(
  deps: SignInDeps<Assertion>,
  input: { readonly challengeId: ChallengeId; readonly assertion: Assertion },
): Promise<Result<SignedIn, ChallengeInvalid | SignInFailed>> {
  const challenge = acceptChallenge(
    await deps.store.takeChallenge(input.challengeId),
    { kind: 'sign-in' },
    deps.clock.nowEpochMs(),
  );
  if (!challenge.ok) {
    return challenge;
  }
  const passkey = await deps.store.findPasskey(input.assertion.credentialId);
  if (passkey === undefined) {
    return err(signInFailed);
  }
  const verified = await deps.verifier.verifyAssertion(input.assertion, challenge.value, passkey);
  if (!verified.ok) {
    return err(signInFailed);
  }
  const person = await deps.store.findPerson(passkey.userId);
  if (person === undefined) {
    throw new Error('A passkey belongs to a person who does not exist.');
  }
  const started = startSession(deps, { userId: passkey.userId, passkeyId: passkey.id });
  await deps.store.recordSignIn({ passkey, signCount: verified.value.signCount, started });
  return ok({ person, started });
}
