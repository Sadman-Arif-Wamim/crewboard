import type { InviteId, OrgId, UserId } from '@crewboard/kernel';
import type { MembershipRole } from './sign-up.ts';

/**
 * One fact about people in an organization's event log. Payloads hold IDs only, never
 * names, so erasing a person never means rewriting history (ADR 0009).
 */
interface EventOf<Type extends string, Payload> {
  readonly type: Type;
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: Payload;
}

export type OrganizationCreated = EventOf<
  'OrganizationCreated',
  { readonly orgId: OrgId; readonly createdBy: UserId }
>;
export type MemberAdded = EventOf<
  'MemberAdded',
  { readonly orgId: OrgId; readonly userId: UserId; readonly role: MembershipRole }
>;

export type IdentityEvent = OrganizationCreated | MemberAdded;

/** An admin gave a member another role. `changedBy` is the member, when they gave up their own. */
export type MemberRoleChanged = EventOf<
  'MemberRoleChanged',
  {
    readonly orgId: OrgId;
    readonly userId: UserId;
    /** The role they have from now on. */
    readonly role: MembershipRole;
    readonly changedBy: UserId;
  }
>;

/** A member is one no more. `removedBy` is the member, when they left by themselves. */
export type MemberRemoved = EventOf<
  'MemberRemoved',
  { readonly orgId: OrgId; readonly userId: UserId; readonly removedBy: UserId }
>;

/** An admin made a link that lets one person join. */
export type InviteCreated = EventOf<
  'InviteCreated',
  { readonly orgId: OrgId; readonly inviteId: InviteId; readonly createdBy: UserId }
>;

/**
 * An open invite lets nobody join any more. `revokedBy` is the admin who revoked it, or whoever ended
 * its maker's time as an admin.
 */
export type InviteRevoked = EventOf<
  'InviteRevoked',
  { readonly orgId: OrgId; readonly inviteId: InviteId; readonly revokedBy: UserId }
>;

/** Someone joined with an invite, which used it up. `MemberAdded` follows it. */
export type InviteAccepted = EventOf<
  'InviteAccepted',
  { readonly orgId: OrgId; readonly inviteId: InviteId; readonly acceptedBy: UserId }
>;
