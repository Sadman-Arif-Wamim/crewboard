import type { DraftTicket, TicketDecision } from '@crewboard/domain';
import type { Result } from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';

/** Where the ticket's event landed in the organization's log: its consistency token. */
export interface RecordedTicket {
  readonly eventSeq: number;
}

/**
 * Tickets, inside one transaction of the organization that owns them: the transaction of the
 * write that also stores its idempotency record, so the ticket, its event and the record commit
 * together or not at all.
 */
export interface TicketStore {
  /**
   * Adds a new draft and appends its event, unless the organization has no project with the
   * ticket's project ID: then writes nothing and leaves the transaction usable. Only a draft is
   * accepted, because a ticket's status changes only through transitions (architecture rule 1).
   */
  create(
    decision: TicketDecision<DraftTicket>,
    traceId: string,
  ): Promise<Result<RecordedTicket, ProjectNotFound>>;
}
