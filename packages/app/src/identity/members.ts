// An organization's members (ADR 0059): every member reads the list, admins change it, and anyone
// may leave.
import {
  decideMemberRemoval,
  decideRoleChange,
  memberNotFound,
  revokeInvites,
  type AdminRequired,
  type LastAdmin,
  type MemberNotFound,
  type MembershipRole,
} from '@crewboard/domain';
import {
  err,
  ok,
  type CancellationSignal,
  type Clock,
  type OrgId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import { checkPageSize, pageOf, type PageOf } from '../paging.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import { notAMember, type NotAMember } from './errors.ts';
import type {
  FormerMember,
  MemberReader,
  MemberStore,
  OrganizationMember,
  PeoplePage,
} from './member-ports.ts';

export interface MemberReadDeps {
  readonly reader: MemberReader;
  readonly tracer: Tracer;
}

export type PeopleInput = PeoplePage & { readonly orgId: OrgId };

/** A page of the organization's members, in ID order, for one of them. */
export function listMembers(
  deps: MemberReadDeps,
  { orgId, afterId, limit }: PeopleInput,
  signal: CancellationSignal,
): Promise<PageOf<OrganizationMember, UserId>> {
  return inUseCaseSpan(deps.tracer, 'listMembers', async () => {
    checkPageSize(limit);
    return pageOf(await deps.reader.members(orgId, { afterId, limit: limit + 1 }, signal), limit);
  });
}

/** A page of the people who left the organization, in ID order, for a member of it. */
export function listFormerMembers(
  deps: MemberReadDeps,
  { orgId, afterId, limit }: PeopleInput,
  signal: CancellationSignal,
): Promise<PageOf<FormerMember, UserId>> {
  return inUseCaseSpan(deps.tracer, 'listFormerMembers', async () => {
    checkPageSize(limit);
    const page = { afterId, limit: limit + 1 };
    return pageOf(await deps.reader.formerMembers(orgId, page, signal), limit);
  });
}

export interface MemberChangeDeps {
  readonly clock: Clock;
  /** Inside a transaction of the organization. */
  readonly store: MemberStore;
  readonly tracer: Tracer;
}

export type MemberChangeFailure = NotAMember | AdminRequired | MemberNotFound | LastAdmin;

/**
 * An admin gives a member another role, their own included. Their open invites are revoked with it
 * (ADR 0060). The role they have already changes nothing and records no event. Whether the caller is an admin is decided again under the lock,
 * since the request was let in before it.
 */
export function changeMemberRole(
  deps: MemberChangeDeps,
  input: {
    readonly orgId: OrgId;
    readonly userId: UserId;
    readonly role: MembershipRole;
    readonly changedBy: UserId;
    readonly traceId: string;
  },
): Promise<
  Result<{ readonly member: OrganizationMember; readonly eventSeq: number }, MemberChangeFailure>
> {
  return inUseCaseSpan(deps.tracer, 'changeMemberRole', async () => {
    const { orgId, userId, role, changedBy } = input;
    const { actorRole, member, admins, openInvites } = await deps.store.lock(
      changedBy,
      userId,
      deps.clock.nowEpochMs(),
    );
    if (actorRole === undefined) {
      return err(notAMember);
    }
    const changed = decideRoleChange(
      deps,
      { actorRole, role: member?.role, admins },
      { orgId, userId, role, changedBy },
    );
    if (!changed.ok) {
      return changed;
    }
    if (member === undefined) {
      return err(memberNotFound);
    }
    const eventSeq =
      changed.value === undefined
        ? await deps.store.latestEventSeq()
        : (
            await deps.store.changeRole(
              changed.value,
              revokeInvites(deps, openInvites, { orgId, revokedBy: changedBy }),
              input.traceId,
            )
          ).eventSeq;
    return ok({ member: { ...member, role }, eventSeq });
  });
}

/**
 * An admin removes a member, or someone leaves by themselves. It counts from their next request, and
 * ends their live streams, which check access before they send its event. Their open invites are
 * revoked, or they could come back with one (ADR 0060).
 */
export function removeMember(
  deps: MemberChangeDeps,
  input: {
    readonly orgId: OrgId;
    readonly userId: UserId;
    readonly removedBy: UserId;
    readonly traceId: string;
  },
): Promise<Result<{ readonly eventSeq: number }, MemberChangeFailure>> {
  return inUseCaseSpan(deps.tracer, 'removeMember', async () => {
    const { orgId, userId, removedBy } = input;
    const { actorRole, member, admins, openInvites } = await deps.store.lock(
      removedBy,
      userId,
      deps.clock.nowEpochMs(),
    );
    if (actorRole === undefined) {
      return err(notAMember);
    }
    const removed = decideMemberRemoval(
      deps,
      { actorRole, role: member?.role, admins },
      { orgId, userId, removedBy },
    );
    if (!removed.ok) {
      return removed;
    }
    const revoked = revokeInvites(deps, openInvites, { orgId, revokedBy: removedBy });
    return ok(await deps.store.remove(removed.value, revoked, input.traceId));
  });
}
