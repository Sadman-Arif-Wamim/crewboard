// Invites in memory, over the in-memory members, for tests of this package and of the server. Like the
// Postgres ones, they decide nothing.
import { inviteTokenTaken, isInviteOpen, type InviteTokenHash } from '@crewboard/domain';
import { err, ok, type InviteId, type OrgId } from '@crewboard/kernel';
import type { InMemoryIdentityStore } from '../testing.ts';
import type {
  FoundInvite,
  InviteReader,
  InviteStore,
  JoinGateway,
  JoinStore,
} from './invite-ports.ts';
import type { InMemoryMembers } from './member-test-support.ts';

export interface InMemoryInvites extends InviteReader, JoinGateway {
  storeIn(orgId: OrgId): InviteStore;
  /** What is stored of each token, by invite. */
  readonly tokenHashes: Map<InviteId, InviteTokenHash>;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

export function createInMemoryInvites(
  identities: InMemoryIdentityStore,
  members: InMemoryMembers,
): InMemoryInvites {
  const { state } = identities;
  const tokenHashes: InMemoryInvites['tokenHashes'] = new Map();
  const { invites } = members;
  const withHash = (tokenHash: InviteTokenHash) =>
    [...invites.values()].find(({ id }) => {
      const stored = tokenHashes.get(id);
      return stored !== undefined && sameBytes(stored, tokenHash);
    });
  const openOf = (orgId: OrgId, nowEpochMs: number) =>
    [...invites.values()].filter(
      (invite) => invite.orgId === orgId && isInviteOpen(invite, nowEpochMs),
    );
  const record = (type: string, payload: object, traceId: string) => {
    members.events.push({ type, traceId, payload });
    return { eventSeq: members.events.length };
  };

  const joinStoreIn = (orgId: OrgId): JoinStore => ({
    lock: (tokenHash, userId) => {
      const found = withHash(tokenHash);
      const invite = found?.orgId === orgId ? found : undefined;
      return Promise.resolve({
        invite,
        inviterRole:
          invite === undefined ? undefined : state.memberships.get(`${orgId}/${invite.createdBy}`),
        role: state.memberships.get(`${orgId}/${userId}`),
      });
    },
    createAccount: (account, started) =>
      Promise.resolve(identities.createAccount(account, started)),
    join: ({ accepted, added }, traceId) => {
      const { inviteId, acceptedBy } = accepted.payload;
      const invite = invites.get(inviteId);
      if (invite === undefined) {
        throw new Error('A used invite does not exist.');
      }
      invites.set(inviteId, { ...invite, state: { kind: 'used', usedBy: acceptedBy } });
      state.memberships.set(`${orgId}/${added.payload.userId}`, added.payload.role);
      record(accepted.type, accepted.payload, traceId);
      record(added.type, added.payload, traceId);
      return Promise.resolve();
    },
  });

  return {
    tokenHashes,
    openInvites: (orgId, nowEpochMs) => Promise.resolve(openOf(orgId, nowEpochMs)),
    storeIn: (orgId) => ({
      lock: (actorId, nowEpochMs) =>
        Promise.resolve({
          actorRole: state.memberships.get(`${orgId}/${actorId}`),
          openInvites: openOf(orgId, nowEpochMs).length,
        }),
      find: (inviteId) => {
        const invite = invites.get(inviteId);
        return Promise.resolve(invite?.orgId === orgId ? invite : undefined);
      },
      create: ({ invite, event }, tokenHash, traceId) => {
        if (withHash(tokenHash) !== undefined) {
          return Promise.resolve(err(inviteTokenTaken));
        }
        invites.set(invite.id, invite);
        tokenHashes.set(invite.id, tokenHash);
        return Promise.resolve(ok(record(event.type, event.payload, traceId)));
      },
      revoke: (events, traceId) => {
        members.revoke(events, traceId);
        return Promise.resolve({ eventSeq: members.events.length });
      },
    }),
    find: (tokenHash, userId): Promise<FoundInvite | undefined> => {
      const invite = withHash(tokenHash);
      if (
        invite === undefined ||
        invite.state.kind === 'revoked' ||
        (invite.state.kind === 'used' && invite.state.usedBy !== userId)
      ) {
        return Promise.resolve(undefined);
      }
      const name = state.organizations.get(invite.orgId);
      const inviter = state.people.get(invite.createdBy);
      if (name === undefined || inviter === undefined) {
        throw new Error('An invite is of no organization or person.');
      }
      return Promise.resolve({
        organization: { id: invite.orgId, name },
        invitedBy: inviter.displayName,
        invite,
      });
    },
    join: (orgId, work) => work(joinStoreIn(orgId)),
  };
}
