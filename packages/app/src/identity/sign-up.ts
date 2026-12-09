import {
  acceptChallenge,
  decideSignUp,
  issueChallenge,
  parseDisplayName,
  parseOrganizationName,
  startSession,
  type Challenge,
  type ChallengeInvalid,
  type InvalidName,
  type OrganizationName,
  type StartedSession,
} from '@crewboard/domain';
import {
  UserId,
  err,
  ok,
  type CancellationSignal,
  type ChallengeId,
  type Result,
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
  OrganizationMembership,
  PasskeyVerifier,
  Person,
} from './ports.ts';

export interface SignUpDeps<Registration extends CredentialResponse> extends CoreDeps {
  readonly store: IdentityStore;
  readonly verifier: PasskeyVerifier<Registration, CredentialResponse>;
  readonly tracer: Tracer;
}

/** What the browser needs to create the new person's first passkey. */
export interface SignUpStarted {
  readonly challenge: Challenge;
  readonly person: Person;
}

/**
 * Starts a sign-up: a display name is all it asks for. The person's ID is chosen now, bound to
 * the challenge and stored on the authenticator, but nobody is created until sign-up completes.
 */
export function beginSignUp(
  deps: Pick<SignUpDeps<CredentialResponse>, 'clock' | 'ids' | 'random' | 'store' | 'tracer'>,
  input: { readonly displayName: string },
  signal: CancellationSignal,
): Promise<Result<SignUpStarted, InvalidName>> {
  return inUseCaseSpan(deps.tracer, 'beginSignUp', async () => {
    const displayName = parseDisplayName(input.displayName);
    if (!displayName.ok) {
      return displayName;
    }
    const userId = UserId.generate(deps.ids);
    const challenge = issueChallenge(deps, {
      kind: 'sign-up',
      userId,
      displayName: displayName.value,
    });
    await deps.store.saveChallenge(challenge, signal);
    return ok({ challenge, person: { id: userId, displayName: displayName.value } });
  });
}

export interface SignedUp {
  readonly person: Person;
  readonly organization: OrganizationMembership;
  readonly started: StartedSession;
}

export type SignUpFailure =
  InvalidName | ChallengeInvalid | PasskeyAlreadyRegistered | PasskeyRejected;

function parseOptionalOrganizationName(
  input: string | undefined,
): Result<OrganizationName | undefined, InvalidName> {
  return input === undefined ? ok(undefined) : parseOrganizationName(input);
}

/**
 * Completes a sign-up: creates the person, their first passkey and their first organization,
 * and signs them in. A passkey that is already registered is refused before the challenge is
 * even looked at, so a retried sign-up whose first attempt succeeded is told to sign in rather
 * than to start again, and never creates a second account.
 */
export function completeSignUp<Registration extends CredentialResponse>(
  deps: SignUpDeps<Registration>,
  input: {
    readonly challengeId: ChallengeId;
    readonly registration: Registration;
    readonly organizationName?: string;
    readonly traceId: string;
  },
  signal: CancellationSignal,
): Promise<Result<SignedUp, SignUpFailure>> {
  return inUseCaseSpan(deps.tracer, 'completeSignUp', async () => {
    const organizationName = parseOptionalOrganizationName(input.organizationName);
    if (!organizationName.ok) {
      return organizationName;
    }
    const taken = await deps.store.takeChallenge(input.challengeId, signal);
    if ((await deps.store.findPasskey(input.registration.credentialId, signal)) !== undefined) {
      return err(passkeyAlreadyRegistered);
    }
    const challenge = acceptChallenge(taken, { kind: 'sign-up' }, deps.clock.nowEpochMs());
    if (!challenge.ok) {
      return challenge;
    }
    const credential = await deps.verifier.verifyRegistration(input.registration, challenge.value);
    if (!credential.ok) {
      return credential;
    }
    const decision = decideSignUp(deps, {
      ceremony: challenge.value.ceremony,
      organizationName: organizationName.value,
      credential: credential.value,
    });
    const started = startSession(deps, {
      userId: decision.user.id,
      passkeyId: decision.passkey.id,
    });
    const stored = await deps.store.signUp(decision, started, input.traceId, signal);
    if (!stored.ok) {
      return stored;
    }
    return ok({
      person: { id: decision.user.id, displayName: decision.user.displayName },
      organization: {
        orgId: decision.organization.id,
        name: decision.organization.name,
        role: decision.membership.role,
      },
      started,
    });
  });
}
