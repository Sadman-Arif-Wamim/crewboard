import type { DraftTicket, Ticket, TicketDecision } from '@crewboard/domain';
import type {
  CancellationSignal,
  DomainError,
  OrgId,
  ProjectId,
  Result,
  TicketId,
} from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';

/** The project has no ticket with this ID. */
export type TicketNotFound = DomainError<'TicketNotFound'>;

export const ticketNotFound: TicketNotFound = {
  code: 'TicketNotFound',
  message: 'The project has no ticket with that ID.',
};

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

/** Where a page of a project's tickets starts, and how long it is. */
export interface TicketPageRequest {
  /** The page starts after this ticket; without it, at the project's first ticket. */
  readonly afterId: TicketId | undefined;
  readonly limit: number;
}

/** A project's tickets read in one snapshot, with the organization's event log position in it. */
export interface TicketSnapshot {
  /**
   * In id order. Ticket IDs are UUIDv7, so that is the order they were created in, to the
   * millisecond; within one millisecond it is random but stable.
   */
  readonly tickets: readonly Ticket[];
  /** The `seq` of the organization's latest event in the same snapshot, or 0 before its first. */
  readonly eventSeq: number;
}

/** One ticket, with the organization's event log position in the snapshot it was read in. */
export interface FoundTicket {
  readonly ticket: Ticket;
  readonly eventSeq: number;
}

/**
 * Reads the organization's tickets, each call in its own read-only snapshot (ADR 0024). The
 * project is looked up in the same snapshot, so an unknown project is told apart from an empty
 * one, and from a project that lacks the ticket.
 */
export interface TicketReader {
  list(
    orgId: OrgId,
    projectId: ProjectId,
    page: TicketPageRequest,
    signal: CancellationSignal,
  ): Promise<Result<TicketSnapshot, ProjectNotFound>>;
  get(
    orgId: OrgId,
    projectId: ProjectId,
    ticketId: TicketId,
    signal: CancellationSignal,
  ): Promise<Result<FoundTicket, ProjectNotFound | TicketNotFound>>;
}
