// Who may change an organization's members (ADR 0059). Every change is decided from a standing read
// under the organization's lock, so two admins who act at once are judged one after the other.
import { err, ok, type Clock, type OrgId, type Result, type UserId } from '@crewboard/kernel';
import type { AdminRequired, LastAdmin, MemberNotFound } from './errors.ts';
import type { MemberRemoved, MemberRoleChanged } from './events.ts';
import type { MembershipRole } from './sign-up.ts';

/** What a change of one member depends on, as it is while the organization is locked. */
export interface MemberStanding {
  /** The role of whoever makes the change. */
  readonly actorRole: MembershipRole;
  /** The role of the member it is about; undefined if the organization has no such member. */
  readonly role: MembershipRole | undefined;
  /** How many admins the organization has. */
  readonly admins: number;
}

export const adminRequired: AdminRequired = {
  code: 'AdminRequired',
  message: 'Only an organization admin may do this.',
};

export const memberNotFound: MemberNotFound = {
  code: 'MemberNotFound',
  message: 'The organization has no such member.',
};

const lastAdmin: LastAdmin = {
  code: 'LastAdmin',
  message: 'An organization needs at least one admin. Make someone else an admin first.',
};

/** Whether the member is the only admin there is, so that losing them would leave none. */
function isLastAdmin({ role, admins }: MemberStanding): boolean {
  return role === 'admin' && admins <= 1;
}

/**
 * Decides whether an admin may give a member another role: anyone's, their own included, while an
 * admin remains. The role they have already is no change, and answers undefined.
 */
export function decideRoleChange(
  deps: { readonly clock: Clock },
  standing: MemberStanding,
  input: {
    readonly orgId: OrgId;
    readonly userId: UserId;
    readonly role: MembershipRole;
    readonly changedBy: UserId;
  },
): Result<MemberRoleChanged | undefined, AdminRequired | MemberNotFound | LastAdmin> {
  if (standing.actorRole !== 'admin') {
    return err(adminRequired);
  }
  if (standing.role === undefined) {
    return err(memberNotFound);
  }
  if (standing.role === input.role) {
    return ok(undefined);
  }
  if (isLastAdmin(standing)) {
    return err(lastAdmin);
  }
  return ok({
    type: 'MemberRoleChanged',
    version: 1,
    occurredAtEpochMs: deps.clock.nowEpochMs(),
    payload: input,
  });
}

/**
 * Decides whether someone may take a member out of the organization: an admin anyone, and a member
 * only themselves, while an admin remains.
 */
export function decideMemberRemoval(
  deps: { readonly clock: Clock },
  standing: MemberStanding,
  input: { readonly orgId: OrgId; readonly userId: UserId; readonly removedBy: UserId },
): Result<MemberRemoved, AdminRequired | MemberNotFound | LastAdmin> {
  if (standing.actorRole !== 'admin' && input.userId !== input.removedBy) {
    return err(adminRequired);
  }
  if (standing.role === undefined) {
    return err(memberNotFound);
  }
  if (isLastAdmin(standing)) {
    return err(lastAdmin);
  }
  return ok({
    type: 'MemberRemoved',
    version: 1,
    occurredAtEpochMs: deps.clock.nowEpochMs(),
    payload: input,
  });
}
