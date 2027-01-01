// An organization's members in memory, over the in-memory identity store, for tests of this package
// and of the server. It decides nothing: like the Postgres one, it stores what the use cases decided.
import type {
  OrganizationMember,
  FormerMember,
  MemberReader,
  MemberStore,
} from './member-ports.ts';
import {
  isInviteOpen,
  type Invite,
  type InviteRevoked,
  type MembershipRole,
} from '@crewboard/domain';
import { UserId, type InviteId, type OrgId } from '@crewboard/kernel';
import type { Person } from './ports.ts';

/** The part of the in-memory identity store that says who is where. */
interface Memberships {
  readonly people: Map<UserId, Person>;
  /** By organization and user ID, joined by a slash. */
  readonly memberships: Map<string, MembershipRole>;
}

export interface InMemoryMembers extends MemberReader {
  storeIn(orgId: OrgId): MemberStore;
  /** Every organization's invites, open or not. */
  readonly invites: Map<InviteId, Invite>;
  /** Stores that invites are revoked, with their events. */
  revoke(events: readonly InviteRevoked[], traceId: string): void;
  /** What was recorded, in order, in every organization: the event with its trace ID. */
  readonly events: { readonly type: string; readonly traceId: string; readonly payload: object }[];
}

/** When everyone in the in-memory store joined. */
export const exampleJoinedAtEpochMs = 1_780_000_000_000;

export function createInMemoryMembers({ people, memberships }: Memberships): InMemoryMembers {
  const events: InMemoryMembers['events'] = [];
  const former = new Map<OrgId, FormerMember[]>();
  const invites: InMemoryMembers['invites'] = new Map();
  const personOf = (id: UserId): Person => {
    const person = people.get(id);
    if (person === undefined) {
      throw new Error('A member does not exist.');
    }
    return person;
  };
  const membersOf = (orgId: OrgId): readonly OrganizationMember[] =>
    [...memberships].flatMap(([key, role]) => {
      const [org, user] = key.split('/');
      const id = UserId.parse(user);
      return org === orgId && id.ok
        ? [
            {
              id: id.value,
              displayName: personOf(id.value).displayName,
              role,
              joinedAtEpochMs: exampleJoinedAtEpochMs,
            },
          ]
        : [];
    });
  const page = <Someone extends { readonly id: UserId }>(
    everyone: readonly Someone[],
    { afterId, limit }: { readonly afterId: UserId | undefined; readonly limit: number },
  ): readonly Someone[] =>
    everyone
      .filter(({ id }) => afterId === undefined || id > afterId)
      .toSorted((left, right) => (left.id < right.id ? -1 : 1))
      .slice(0, limit);
  const record = (event: { readonly type: string; readonly payload: object }, traceId: string) => {
    events.push({ type: event.type, traceId, payload: event.payload });
    return Promise.resolve({ eventSeq: events.length });
  };

  const revoke: InMemoryMembers['revoke'] = (revoked, traceId) => {
    for (const event of revoked) {
      const invite = invites.get(event.payload.inviteId);
      if (invite === undefined) {
        throw new Error('A revoked invite does not exist.');
      }
      invites.set(invite.id, { ...invite, state: { kind: 'revoked' } });
      events.push({ type: event.type, traceId, payload: event.payload });
    }
  };

  return {
    ...{ events, invites, revoke },
    members: (orgId, request) => Promise.resolve(page(membersOf(orgId), request)),
    formerMembers: (orgId, request) => Promise.resolve(page(former.get(orgId) ?? [], request)),
    storeIn: (orgId) => ({
      lock: (actorId, userId, nowEpochMs) => {
        const members = membersOf(orgId);
        return Promise.resolve({
          actorRole: members.find(({ id }) => id === actorId)?.role,
          member: members.find(({ id }) => id === userId),
          admins: members.filter(({ role }) => role === 'admin').length,
          openInvites: [...invites.values()]
            .filter((invite) => invite.orgId === orgId && invite.createdBy === userId)
            .filter((invite) => isInviteOpen(invite, nowEpochMs))
            .map(({ id }) => id),
        });
      },
      changeRole: (event, revoked, traceId) => {
        revoke(revoked, traceId);
        memberships.set(`${orgId}/${event.payload.userId}`, event.payload.role);
        return record(event, traceId);
      },
      remove: (event, revoked, traceId) => {
        revoke(revoked, traceId);
        const { displayName } = personOf(event.payload.userId);
        memberships.delete(`${orgId}/${event.payload.userId}`);
        former.set(orgId, [
          ...(former.get(orgId) ?? []),
          { id: event.payload.userId, displayName, leftAtEpochMs: event.occurredAtEpochMs },
        ]);
        return record(event, traceId);
      },
      latestEventSeq: () => Promise.resolve(events.length),
    }),
  };
}
