import {
  assertNever,
  err,
  ok,
  type CancellationSignal,
  type OrgId,
  type Result,
} from '@crewboard/kernel';
import { checkSession, type MembershipRole, type Session } from '@crewboard/domain';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import { notAMember, unauthenticated, type NotAMember, type Unauthenticated } from './errors.ts';
import type {
  CoreDeps,
  IdentityStore,
  OrganizationMembership,
  Person,
  SignedInStore,
} from './ports.ts';

export interface SessionDeps {
  readonly clock: CoreDeps['clock'];
  readonly store: IdentityStore;
  readonly tracer: Tracer;
}

/** `resolveSession` without its span, so `resolveMember` records one span, not two. */
async function sessionOf(
  deps: SessionDeps,
  token: Uint8Array,
  signal: CancellationSignal,
): Promise<Result<Session, Unauthenticated>> {
  const session = await deps.store.findSession(token, signal);
  if (session === undefined) {
    return err(unauthenticated);
  }
  const verdict = checkSession(session, deps.clock.nowEpochMs());
  switch (verdict.kind) {
    case 'expired':
    case 'idle':
      return err(unauthenticated);
    case 'active':
      if (verdict.recordActivity) {
        await deps.store.recordActivity(session.id, deps.clock.nowEpochMs(), signal);
      }
      return ok(session);
    default:
      return assertNever(verdict);
  }
}

/**
 * Finds who a session token signs in. A token that is unknown, revoked, expired or idle signs in
 * nobody. Activity is recorded at most once a minute, which keeps an active session from idling.
 */
export function resolveSession(
  deps: SessionDeps,
  token: Uint8Array,
  signal: CancellationSignal,
): Promise<Result<Session, Unauthenticated>> {
  return inUseCaseSpan(deps.tracer, 'resolveSession', () => sessionOf(deps, token, signal));
}

export interface Member {
  readonly session: Session;
  readonly role: MembershipRole;
}

/** Finds who a session token signs in, and checks that they belong to `orgId`. */
export function resolveMember(
  deps: SessionDeps,
  input: { readonly token: Uint8Array; readonly orgId: OrgId },
  signal: CancellationSignal,
): Promise<Result<Member, Unauthenticated | NotAMember>> {
  return inUseCaseSpan(deps.tracer, 'resolveMember', async () => {
    const session = await sessionOf(deps, input.token, signal);
    if (!session.ok) {
      return session;
    }
    const role = await deps.store.roleOf(input.orgId, session.value.userId, signal);
    return role === undefined ? err(notAMember) : ok({ session: session.value, role });
  });
}

export interface Me {
  readonly person: Person;
  readonly organizations: readonly OrganizationMembership[];
}

/** The signed-in person and the organizations they belong to, so a client can select one. */
export function describeMe(
  deps: Pick<SessionDeps, 'store' | 'tracer'>,
  session: Session,
  signal: CancellationSignal,
): Promise<Me> {
  return inUseCaseSpan(deps.tracer, 'describeMe', async () => {
    const person = await deps.store.findPerson(session.userId, signal);
    if (person === undefined) {
      throw new Error('A session belongs to a person who does not exist.');
    }
    return { person, organizations: await deps.store.organizationsOf(session.userId, signal) };
  });
}

/** Ends the session the token belongs to. Signing out twice changes nothing more. */
export function signOut(
  deps: {
    readonly clock: CoreDeps['clock'];
    readonly store: SignedInStore;
    readonly tracer: Tracer;
  },
  token: Uint8Array,
): Promise<void> {
  return inUseCaseSpan(deps.tracer, 'signOut', async () => {
    await deps.store.revokeSession(token, deps.clock.nowEpochMs());
  });
}
