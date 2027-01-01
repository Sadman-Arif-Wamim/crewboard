import {
  acceptChallenge,
  decideJoin,
  decideSignUp,
  inviteNotUsable,
  issueChallenge,
  newAccount,
  parseDisplayName,
  parseOrganizationName,
  startSession,
  type Challenge,
  type ChallengeInvalid,
  type InvalidName,
  type InviteNotUsable,
  type InviteTokenHash,
  type OrganizationName,
  type RegisteredCredential,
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
import type { JoinGateway } from './invite-ports.ts';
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

type CeremonyFailure = ChallengeInvalid | PasskeyAlreadyRegistered | PasskeyRejected;

export type SignUpFailure = InvalidName | CeremonyFailure;

function parseOptionalOrganizationName(
  input: string | undefined,
): Result<OrganizationName | undefined, InvalidName> {
  return input === undefined ? ok(undefined) : parseOrganizationName(input);
}

interface CompletedCeremony<Registration extends CredentialResponse> {
  readonly challengeId: ChallengeId;
  readonly registration: Registration;
}

/**
 * Uses the challenge up and checks the new passkey. One that is already registered is refused
 * before the challenge is even looked at, so a retried sign-up whose first attempt succeeded is
 * told to sign in rather than to start again, and never creates a second account.
 */
async function checkCeremony<Registration extends CredentialResponse>(
  deps: SignUpDeps<Registration>,
  input: CompletedCeremony<Registration>,
  signal: CancellationSignal,
): Promise<
  Result<
    {
      readonly ceremony: Parameters<typeof newAccount>[1]['ceremony'];
      readonly credential: RegisteredCredential;
    },
    CeremonyFailure
  >
> {
  const taken = await deps.store.takeChallenge(input.challengeId, signal);
  if ((await deps.store.findPasskey(input.registration.credentialId, signal)) !== undefined) {
    return err(passkeyAlreadyRegistered);
  }
  const challenge = acceptChallenge(taken, { kind: 'sign-up' }, deps.clock.nowEpochMs());
  if (!challenge.ok) {
    return challenge;
  }
  const credential = await deps.verifier.verifyRegistration(input.registration, challenge.value);
  return credential.ok
    ? ok({ ceremony: challenge.value.ceremony, credential: credential.value })
    : credential;
}

/**
 * Completes a sign-up: creates the person, their first passkey and their first organization,
 * and signs them in.
 */
export function completeSignUp<Registration extends CredentialResponse>(
  deps: SignUpDeps<Registration>,
  input: CompletedCeremony<Registration> & {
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
    const checked = await checkCeremony(deps, input, signal);
    if (!checked.ok) {
      return checked;
    }
    const decision = decideSignUp(deps, {
      ...checked.value,
      organizationName: organizationName.value,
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

/**
 * Completes a sign-up with an invite's link: creates the person and their first passkey, makes them
 * a member of the organization that invited them, and signs them in. They get no organization of
 * their own. All of it happens in one transaction, so a sign-up that fails leaves the link unused.
 */
export function completeInvitedSignUp<Registration extends CredentialResponse>(
  deps: SignUpDeps<Registration> & { readonly gateway: JoinGateway },
  input: CompletedCeremony<Registration> & {
    readonly tokenHash: InviteTokenHash;
    readonly traceId: string;
  },
  signal: CancellationSignal,
): Promise<Result<SignedUp, CeremonyFailure | InviteNotUsable>> {
  return inUseCaseSpan(deps.tracer, 'completeInvitedSignUp', async () => {
    const checked = await checkCeremony(deps, input, signal);
    if (!checked.ok) {
      return checked;
    }
    const found = await deps.gateway.find(input.tokenHash, undefined, signal);
    if (found === undefined) {
      return err(inviteNotUsable);
    }
    const { user, passkey } = newAccount(deps, checked.value);
    const started = startSession(deps, { userId: user.id, passkeyId: passkey.id });
    const { id: orgId, name } = found.organization;
    return deps.gateway.join(
      orgId,
      async (store): Promise<Result<SignedUp, PasskeyAlreadyRegistered | InviteNotUsable>> => {
        const decided = decideJoin(deps, await store.lock(input.tokenHash, user.id), user.id);
        if (!decided.ok) {
          return decided;
        }
        if (decided.value.kind !== 'joins') {
          throw new Error('Somebody who has no account yet is a member already.');
        }
        const created = await store.createAccount({ user, passkey }, started);
        if (!created.ok) {
          return created;
        }
        await store.join(decided.value, input.traceId);
        return ok({
          person: { id: user.id, displayName: user.displayName },
          organization: { orgId, name, role: decided.value.role },
          started,
        });
      },
      signal,
    );
  });
}
