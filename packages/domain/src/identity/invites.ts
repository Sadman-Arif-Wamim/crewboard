// Invites to an organization (ADR 0060). A link lets one person join, for a week, unless it is revoked
// before. Everything here is decided from a standing read under the organization's lock, the one that
// changes of its members take (ADR 0059).
import {
  err,
  InviteId,
  ok,
  type Brand,
  type Clock,
  type IdGenerator,
  type OrgId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type {
  AdminRequired,
  InviteNotFound,
  InviteNotUsable,
  InviteTokenTaken,
  TooManyInvites,
} from './errors.ts';
import type { InviteAccepted, InviteCreated, InviteRevoked, MemberAdded } from './events.ts';
import { adminRequired } from './members.ts';
import type { MembershipRole } from './sign-up.ts';

/** An invite lets someone join for this long after it was made. */
export const inviteLifetimeMs = 7 * 24 * 60 * 60_000;

/** How many invites of one organization may be open at once. */
export const maxOpenInvites = 20;

/** Bytes in the SHA-256 hash of an invite's token. */
export const inviteTokenHashLength = 32;

/** What is known of an invite's token: its SHA-256 hash. The token itself is never stored. */
export type InviteTokenHash = Brand<Uint8Array, 'InviteTokenHash'>;

/** Takes `bytes` as a token's hash; undefined if they are not as long as one. */
export function parseInviteTokenHash(bytes: Uint8Array): InviteTokenHash | undefined {
  // Safe: the length is all that tells a hash from other bytes.
  return bytes.length === inviteTokenHashLength ? (bytes as InviteTokenHash) : undefined;
}

export type InviteState =
  /** Nobody used or revoked it. It may still have expired. */
  | { readonly kind: 'unused' }
  | { readonly kind: 'used'; readonly usedBy: UserId }
  | { readonly kind: 'revoked' };

export interface Invite {
  readonly id: InviteId;
  readonly orgId: OrgId;
  readonly createdBy: UserId;
  readonly createdAtEpochMs: number;
  readonly expiresAtEpochMs: number;
  readonly state: InviteState;
}

export const inviteNotFound: InviteNotFound = {
  code: 'InviteNotFound',
  message: 'The organization has no such open invite.',
};

const tooManyInvites: TooManyInvites = {
  code: 'TooManyInvites',
  message: `An organization has at most ${String(maxOpenInvites)} open invites. Revoke one first.`,
};

export const inviteTokenTaken: InviteTokenTaken = {
  code: 'InviteTokenTaken',
  message: 'An invite was already made with this token. Make a new token.',
};

export const inviteNotUsable: InviteNotUsable = {
  code: 'InviteNotUsable',
  message:
    'This invite link can’t be used. It may be incomplete, used, revoked or expired. Ask for a new one.',
};

/** Whether the invite can still let someone join at `nowEpochMs`. */
export function isInviteOpen(
  invite: Pick<Invite, 'expiresAtEpochMs' | 'state'>,
  nowEpochMs: number,
): boolean {
  return invite.state.kind === 'unused' && nowEpochMs < invite.expiresAtEpochMs;
}

/** An invite to store, and its event. */
export interface InviteDecision {
  readonly invite: Invite;
  readonly event: InviteCreated;
}

/** Decides whether an admin may make one more invite. */
export function decideInvite(
  deps: { readonly clock: Clock; readonly ids: IdGenerator },
  standing: {
    readonly actorRole: MembershipRole;
    /** How many invites of the organization are open. */
    readonly openInvites: number;
  },
  input: { readonly orgId: OrgId; readonly createdBy: UserId },
): Result<InviteDecision, AdminRequired | TooManyInvites> {
  if (standing.actorRole !== 'admin') {
    return err(adminRequired);
  }
  if (standing.openInvites >= maxOpenInvites) {
    return err(tooManyInvites);
  }
  const { orgId, createdBy } = input;
  const now = deps.clock.nowEpochMs();
  const id = InviteId.generate(deps.ids);
  return ok({
    invite: {
      ...{ id, orgId, createdBy },
      createdAtEpochMs: now,
      expiresAtEpochMs: now + inviteLifetimeMs,
      state: { kind: 'unused' },
    },
    event: {
      type: 'InviteCreated',
      version: 1,
      occurredAtEpochMs: now,
      payload: { orgId, inviteId: id, createdBy },
    },
  });
}

/**
 * Revokes open invites. Somebody who is no longer an admin takes theirs with them, or they could
 * come back with one.
 */
export function revokeInvites(
  deps: { readonly clock: Clock },
  inviteIds: readonly InviteId[],
  input: { readonly orgId: OrgId; readonly revokedBy: UserId },
): readonly InviteRevoked[] {
  const now = deps.clock.nowEpochMs();
  return inviteIds.map((inviteId) => ({
    type: 'InviteRevoked',
    version: 1,
    occurredAtEpochMs: now,
    payload: { orgId: input.orgId, inviteId, revokedBy: input.revokedBy },
  }));
}

/** Decides whether an admin may revoke an invite: anyone's, while it is open. */
export function decideInviteRevocation(
  deps: { readonly clock: Clock },
  standing: { readonly actorRole: MembershipRole; readonly invite: Invite | undefined },
  input: { readonly orgId: OrgId; readonly revokedBy: UserId },
): Result<readonly InviteRevoked[], AdminRequired | InviteNotFound> {
  if (standing.actorRole !== 'admin') {
    return err(adminRequired);
  }
  const { invite } = standing;
  if (invite === undefined || !isInviteOpen(invite, deps.clock.nowEpochMs())) {
    return err(inviteNotFound);
  }
  return ok(revokeInvites(deps, [invite.id], input));
}

/** What joining depends on, as it is while the organization is locked. */
export interface JoinStanding {
  /** The invite the link is for; undefined if the organization has none. */
  readonly invite: Invite | undefined;
  /** The role of whoever made it; undefined once they are no member. */
  readonly inviterRole: MembershipRole | undefined;
  /** The role the person has already; undefined for somebody who is no member. */
  readonly role: MembershipRole | undefined;
}

export type JoinDecision =
  /** Nothing changes, and an open link stays open. */
  | { readonly kind: 'already-member'; readonly role: MembershipRole }
  | {
      readonly kind: 'joins';
      readonly role: 'member';
      readonly accepted: InviteAccepted;
      readonly added: MemberAdded;
    };

/**
 * Decides whether somebody joins with a link. The one who used it is told again that they are a
 * member, so a request whose answer was lost can be repeated.
 *
 * Taking an admin's role away revokes their invites. That their role is checked here too covers a
 * server of the release before, which knows no invites and leaves them open.
 */
export function decideJoin(
  deps: { readonly clock: Clock },
  { invite, inviterRole, role }: JoinStanding,
  userId: UserId,
): Result<JoinDecision, InviteNotUsable> {
  if (invite === undefined) {
    return err(inviteNotUsable);
  }
  if (invite.state.kind === 'used' && invite.state.usedBy === userId && role !== undefined) {
    return ok({ kind: 'already-member', role });
  }
  const now = deps.clock.nowEpochMs();
  if (!isInviteOpen(invite, now) || inviterRole !== 'admin') {
    return err(inviteNotUsable);
  }
  if (role !== undefined) {
    return ok({ kind: 'already-member', role });
  }
  const { orgId } = invite;
  return ok({
    kind: 'joins',
    role: 'member',
    accepted: {
      type: 'InviteAccepted',
      version: 1,
      occurredAtEpochMs: now,
      payload: { orgId, inviteId: invite.id, acceptedBy: userId },
    },
    added: {
      type: 'MemberAdded',
      version: 1,
      occurredAtEpochMs: now,
      payload: { orgId, userId, role: 'member' },
    },
  });
}
