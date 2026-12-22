import type { AgentProfile, AgentProfileUpdated } from '@crewboard/domain';
import type { CancellationSignal, OrgId } from '@crewboard/kernel';

/** Reads an organization's agent profile, in a transaction of its own. */
export interface AgentProfileReader {
  /** The default profile until an admin edits it. */
  read(orgId: OrgId, signal: CancellationSignal): Promise<AgentProfile>;
}

/** The profile inside the transaction of an admin's write, which also stores its idempotency record. */
export interface AgentProfileStore {
  /** The profile, which nobody else can edit until the transaction ends. */
  lock(): Promise<AgentProfile>;
  /** Stores the new profile and appends its event; answers the event's seq. */
  save(event: AgentProfileUpdated, traceId: string): Promise<{ readonly eventSeq: number }>;
}
