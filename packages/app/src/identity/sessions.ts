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
import type { CoreDeps, IdentityStore, OrganizationMembership, Person } from './ports.ts';

export interface SessionDeps {
  readonly clock: CoreDeps['clock'];
  readonly store: IdentityStore;
  readonly tracer: Tracer;
}

/** Whether a check counts as the person using their session, which keeps it from idling. */
type Activity = 'record' | 'ignore';

/** `resolveSession` without its span, so `resolveMember` records one span, not two. */
async function sessionOf(
  deps: SessionDeps,
  token: Uint8Array,
  signal: CancellationSignal,
  activity: Activity,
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
      if (verdict.recordActivity && activity === 'record') {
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
  return inUseCaseSpan(deps.tracer, 'resolveSession', () =>
    sessionOf(deps, token, signal, 'record'),
  );
}

export interface Member {
  readonly session: Session;
  readonly role: MembershipRole;
}

async function memberOf(
  deps: SessionDeps,
  input: { readonly token: Uint8Array; readonly orgId: OrgId },
  signal: CancellationSignal,
  activity: Activity,
): Promise<Result<Member, Unauthenticated | NotAMember>> {
  const session = await sessionOf(deps, input.token, signal, activity);
  if (!session.ok) {
    return session;
  }
  const role = await deps.store.roleOf(input.orgId, session.value.userId, signal);
  return role === undefined ? err(notAMember) : ok({ session: session.value, role });
}

/** Finds who a session token signs in, and checks that they belong to `orgId`. */
export function resolveMember(
  deps: SessionDeps,
  input: { readonly token: Uint8Array; readonly orgId: OrgId },
  signal: CancellationSignal,
): Promise<Result<Member, Unauthenticated | NotAMember>> {
  return inUseCaseSpan(deps.tracer, 'resolveMember', () => memberOf(deps, input, signal, 'record'));
}

/**
 * Checks again that a session still signs someone in who belongs to `orgId`, for work that
 * continues after a request, such as the live feed. It records no activity, so a connection left
 * open does not keep an unused session from idling out.
 */
export function checkMember(
  deps: SessionDeps,
  input: { readonly token: Uint8Array; readonly orgId: OrgId },
  signal: CancellationSignal,
): Promise<Result<Member, Unauthenticated | NotAMember>> {
  return inUseCaseSpan(deps.tracer, 'checkMember', () => memberOf(deps, input, signal, 'ignore'));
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

/**
 * Ends the session the token belongs to. It needs no organization, since the person may be in none
 * (ADR 0059). Signing out twice changes nothing more.
 */
export function signOut(
  deps: {
    readonly clock: CoreDeps['clock'];
    readonly store: Pick<IdentityStore, 'revokeSession'>;
    readonly tracer: Tracer;
  },
  token: Uint8Array,
  signal: CancellationSignal,
): Promise<void> {
  return inUseCaseSpan(deps.tracer, 'signOut', async () => {
    await deps.store.revokeSession(token, deps.clock.nowEpochMs(), signal);
  });
}
