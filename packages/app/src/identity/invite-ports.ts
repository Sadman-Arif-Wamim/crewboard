import type {
  DisplayName,
  Invite,
  InviteDecision,
  InviteRevoked,
  InviteTokenHash,
  InviteTokenTaken,
  JoinDecision,
  JoinStanding,
  MembershipRole,
  NewAccount,
  OrganizationName,
  StartedSession,
} from '@crewboard/domain';
import type { CancellationSignal, InviteId, OrgId, Result, UserId } from '@crewboard/kernel';
import type { PasskeyAlreadyRegistered } from './errors.ts';

/** An open invite, as the organization's admins see it. */
export type OpenInvite = Omit<Invite, 'orgId' | 'state'>;

export interface InviteReader {
  /** The organization's open invites, the first to expire first. There are few, so no pages. */
  openInvites(
    orgId: OrgId,
    nowEpochMs: number,
    signal: CancellationSignal,
  ): Promise<readonly OpenInvite[]>;
}

/** An organization's invites inside a write's transaction, which also stores its idempotency record. */
export interface InviteStore {
  /** Locks the organization, as a change of its members does (ADR 0059). */
  lock(
    actorId: UserId,
    nowEpochMs: number,
  ): Promise<{
    /** The role of whoever asks; undefined if they are no member any more. */
    readonly actorRole: MembershipRole | undefined;
    readonly openInvites: number;
  }>;
  find(inviteId: InviteId): Promise<Invite | undefined>;
  /** Refuses, writing nothing, if any organization has an invite with this hash. */
  create(
    decision: InviteDecision,
    tokenHash: InviteTokenHash,
    traceId: string,
  ): Promise<Result<{ readonly eventSeq: number }, InviteTokenTaken>>;
  /** Answers the seq of the last event. */
  revoke(events: readonly InviteRevoked[], traceId: string): Promise<{ readonly eventSeq: number }>;
}

/** What a link shows, before anyone joins with it. */
export interface FoundInvite {
  readonly organization: { readonly id: OrgId; readonly name: OrganizationName };
  /** The name of whoever made it. */
  readonly invitedBy: DisplayName;
  readonly invite: Pick<Invite, 'expiresAtEpochMs' | 'state'>;
}

/** Joining, inside the transaction that `JoinGateway.join` opened. */
export interface JoinStore {
  /** Locks the organization, as a change of its members does, then reads what joining depends on. */
  lock(tokenHash: InviteTokenHash, userId: UserId): Promise<JoinStanding>;
  /** Stores a new person with their session. Refuses if the passkey is registered to anyone. */
  createAccount(
    account: NewAccount,
    started: StartedSession,
  ): Promise<Result<void, PasskeyAlreadyRegistered>>;
  /** Uses the invite up, adds the membership, and appends both events. */
  join(decision: Extract<JoinDecision, { readonly kind: 'joins' }>, traceId: string): Promise<void>;
}

/** Finds the organization a link is for, when nothing else says which, and joins it. */
export interface JoinGateway {
  /**
   * The invite with this hash, while nobody used or revoked it. Whoever used it, named by `userId`,
   * finds it still. It may have expired.
   */
  find(
    tokenHash: InviteTokenHash,
    userId: UserId | undefined,
    signal: CancellationSignal,
  ): Promise<FoundInvite | undefined>;
  /** Runs `work` in one transaction of the organization, undone entirely if it answers an error. */
  join<T, E>(
    orgId: OrgId,
    work: (store: JoinStore) => Promise<Result<T, E>>,
    signal: CancellationSignal,
  ): Promise<Result<T, E>>;
}
