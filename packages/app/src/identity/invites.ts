// Invites to an organization (ADR 0060): admins make, list and revoke them. Whoever has the link sees
// which organization it is for, and joins. These use cases only ever get the hash of a link's token.
import {
  decideInvite,
  decideInviteRevocation,
  decideJoin,
  inviteNotUsable,
  isInviteOpen,
  type AdminRequired,
  type InviteNotFound,
  type InviteNotUsable,
  type InviteTokenHash,
  type InviteTokenTaken,
  type TooManyInvites,
} from '@crewboard/domain';
import {
  err,
  ok,
  type CancellationSignal,
  type Clock,
  type IdGenerator,
  type InviteId,
  type OrgId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import { notAMember, type NotAMember } from './errors.ts';
import type {
  FoundInvite,
  InviteReader,
  InviteStore,
  JoinGateway,
  OpenInvite,
} from './invite-ports.ts';
import type { OrganizationMembership } from './ports.ts';

interface InviteDeps {
  readonly clock: Clock;
  readonly tracer: Tracer;
}

/** The organization's open invites, for an admin of it. */
export function listInvites(
  deps: InviteDeps & { readonly reader: InviteReader },
  orgId: OrgId,
  signal: CancellationSignal,
): Promise<readonly OpenInvite[]> {
  return inUseCaseSpan(deps.tracer, 'listInvites', () =>
    deps.reader.openInvites(orgId, deps.clock.nowEpochMs(), signal),
  );
}

export interface InviteChangeDeps extends InviteDeps {
  /** Inside a transaction of the organization. */
  readonly store: InviteStore;
}

/**
 * An admin makes an invite. Whether they are one is decided again under the lock, since the request
 * was let in before it.
 */
export function createInvite(
  deps: InviteChangeDeps & { readonly ids: IdGenerator },
  input: {
    readonly orgId: OrgId;
    readonly createdBy: UserId;
    readonly tokenHash: InviteTokenHash;
    readonly traceId: string;
  },
): Promise<
  Result<
    { readonly invite: OpenInvite; readonly eventSeq: number },
    NotAMember | AdminRequired | TooManyInvites | InviteTokenTaken
  >
> {
  return inUseCaseSpan(deps.tracer, 'createInvite', async () => {
    const { orgId, createdBy, tokenHash, traceId } = input;
    const { actorRole, openInvites } = await deps.store.lock(createdBy, deps.clock.nowEpochMs());
    if (actorRole === undefined) {
      return err(notAMember);
    }
    const decided = decideInvite(deps, { actorRole, openInvites }, { orgId, createdBy });
    if (!decided.ok) {
      return decided;
    }
    const stored = await deps.store.create(decided.value, tokenHash, traceId);
    return stored.ok ? ok({ invite: decided.value.invite, ...stored.value }) : stored;
  });
}

/** An admin revokes an open invite, whoever made it. */
export function revokeInvite(
  deps: InviteChangeDeps,
  input: {
    readonly orgId: OrgId;
    readonly inviteId: InviteId;
    readonly revokedBy: UserId;
    readonly traceId: string;
  },
): Promise<Result<{ readonly eventSeq: number }, NotAMember | AdminRequired | InviteNotFound>> {
  return inUseCaseSpan(deps.tracer, 'revokeInvite', async () => {
    const { orgId, inviteId, revokedBy, traceId } = input;
    const { actorRole } = await deps.store.lock(revokedBy, deps.clock.nowEpochMs());
    if (actorRole === undefined) {
      return err(notAMember);
    }
    const invite = await deps.store.find(inviteId);
    const decided = decideInviteRevocation(deps, { actorRole, invite }, { orgId, revokedBy });
    return decided.ok ? ok(await deps.store.revoke(decided.value, traceId)) : decided;
  });
}

export interface JoinDeps extends InviteDeps {
  readonly gateway: JoinGateway;
}

/** What an open link is for. It changes nothing, so a link can be opened as often as one likes. */
export function lookUpInvite(
  deps: JoinDeps,
  tokenHash: InviteTokenHash,
  signal: CancellationSignal,
): Promise<Result<FoundInvite, InviteNotUsable>> {
  return inUseCaseSpan(deps.tracer, 'lookUpInvite', async () => {
    const found = await deps.gateway.find(tokenHash, undefined, signal);
    return found !== undefined && isInviteOpen(found.invite, deps.clock.nowEpochMs())
      ? ok(found)
      : err(inviteNotUsable);
  });
}

export interface AcceptedInvite {
  readonly organization: OrganizationMembership;
  /** They belonged to it before this request, which changed nothing. */
  readonly wasMember: boolean;
}

/** Somebody signed in joins with a link. Once they have, asking again changes nothing more. */
export function acceptInvite(
  deps: JoinDeps,
  input: {
    readonly tokenHash: InviteTokenHash;
    readonly userId: UserId;
    readonly traceId: string;
  },
  signal: CancellationSignal,
): Promise<Result<AcceptedInvite, InviteNotUsable>> {
  return inUseCaseSpan(deps.tracer, 'acceptInvite', async () => {
    const { tokenHash, userId, traceId } = input;
    const found = await deps.gateway.find(tokenHash, userId, signal);
    if (found === undefined) {
      return err(inviteNotUsable);
    }
    const { id: orgId, name } = found.organization;
    return deps.gateway.join(
      orgId,
      async (store) => {
        const decided = decideJoin(deps, await store.lock(tokenHash, userId), userId);
        if (!decided.ok) {
          return decided;
        }
        const { kind, role } = decided.value;
        if (decided.value.kind === 'joins') {
          await store.join(decided.value, traceId);
        }
        return ok({
          organization: { orgId, name, role },
          wasMember: kind === 'already-member',
        });
      },
      signal,
    );
  });
}
