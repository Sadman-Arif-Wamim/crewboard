import type {
  DisplayName,
  InviteRevoked,
  MemberRemoved,
  MemberRoleChanged,
  MembershipRole,
} from '@crewboard/domain';
import type { CancellationSignal, InviteId, OrgId, UserId } from '@crewboard/kernel';

/** A member of an organization, as its other members see them. */
export interface OrganizationMember {
  readonly id: UserId;
  readonly displayName: DisplayName;
  readonly role: MembershipRole;
  readonly joinedAtEpochMs: number;
}

/** Someone who was a member and is not any more. */
export interface FormerMember {
  readonly id: UserId;
  /** The name they had when they left. */
  readonly displayName: DisplayName;
  readonly leftAtEpochMs: number;
}

/** Up to `limit` people, in ID order, after the one named, if any. */
export interface PeoplePage {
  readonly afterId: UserId | undefined;
  readonly limit: number;
}

/** Reads who is and was in an organization, each call in a transaction of its own. */
export interface MemberReader {
  members(
    orgId: OrgId,
    page: PeoplePage,
    signal: CancellationSignal,
  ): Promise<readonly OrganizationMember[]>;
  formerMembers(
    orgId: OrgId,
    page: PeoplePage,
    signal: CancellationSignal,
  ): Promise<readonly FormerMember[]>;
}

/** What `MemberStore.lock` found. */
export interface LockedMembers {
  /** The role of whoever makes the change; undefined if they are no member any more. */
  readonly actorRole: MembershipRole | undefined;
  /** The member the change is about, if the organization has them. */
  readonly member: OrganizationMember | undefined;
  readonly admins: number;
  /** The open invites that member made. */
  readonly openInvites: readonly InviteId[];
}

/** An organization's members inside a write's transaction, which also stores its idempotency record. */
export interface MemberStore {
  /** Locks the organization, so that its members change one at a time until the transaction ends. */
  lock(actorId: UserId, userId: UserId, nowEpochMs: number): Promise<LockedMembers>;
  /**
   * Stores the new role and that the member's invites are `revoked`, and appends the events, the
   * role's last; answers its seq.
   */
  changeRole(
    event: MemberRoleChanged,
    revoked: readonly InviteRevoked[],
    traceId: string,
  ): Promise<{ readonly eventSeq: number }>;
  /**
   * Ends the membership, keeps the person among those who left, stores that their invites are
   * `revoked`, and appends the events, the removal's last; answers its seq.
   */
  remove(
    event: MemberRemoved,
    revoked: readonly InviteRevoked[],
    traceId: string,
  ): Promise<{ readonly eventSeq: number }>;
  latestEventSeq(): Promise<number>;
}
