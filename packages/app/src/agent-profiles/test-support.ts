// Agent profiles in memory, for tests of this package and of the server.
import { defaultAgentProfile, type AgentProfile } from '@crewboard/domain';
import type { OrgId } from '@crewboard/kernel';
import type { AgentProfileReader, AgentProfileStore } from './ports.ts';

export interface InMemoryAgentProfiles {
  readonly reader: AgentProfileReader;
  /** The store an admin's write uses, acting for `orgId`. */
  storeFor(orgId: OrgId): AgentProfileStore;
  /** Types of the events appended, in order. */
  readonly events: readonly string[];
}

export function createInMemoryAgentProfiles(): InMemoryAgentProfiles {
  const profiles = new Map<OrgId, AgentProfile>();
  const events: string[] = [];
  const read = (orgId: OrgId) => Promise.resolve(profiles.get(orgId) ?? defaultAgentProfile);
  return {
    reader: { read },
    storeFor: (orgId) => ({
      lock: () => read(orgId),
      save: (event) => {
        if (event.payload.orgId !== orgId) {
          throw new Error('An agent profile was saved for another organization.');
        }
        profiles.set(orgId, event.payload.profile);
        events.push(event.type);
        return Promise.resolve({ eventSeq: events.length });
      },
    }),
    events,
  };
}
