import type {
  BlockerAdded,
  BlockerRemoved,
  DependencyEdges,
  EngineName,
  LabelName,
  NewDraftTicket,
  Ticket,
  TicketDecision,
  TicketKey,
} from '@crewboard/domain';
import type {
  CancellationSignal,
  DomainError,
  EventId,
  OrgId,
  ProjectId,
  Result,
  RunId,
  RunnerId,
  TicketId,
  UserId,
} from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';

/** The project has no ticket with this ID. */
export type TicketNotFound = DomainError<'TicketNotFound'>;

export const ticketNotFound: TicketNotFound = {
  code: 'TicketNotFound',
  message: 'The project has no ticket with that ID.',
};

/** The project has no ticket `ticketId`, when a request names two tickets and must say which. */
export function missingTicket(ticketId: TicketId): TicketNotFound {
  return { code: 'TicketNotFound', message: `The project has no ticket ${ticketId}.` };
}

/** The tickets each ticket waits for, in id order. A ticket that waits for none is absent. */
export type BlockerLists = ReadonlyMap<TicketId, readonly TicketId[]>;

/** Each ticket's labels, in the order they are shown. A ticket that has none is absent. */
export type LabelLists = ReadonlyMap<TicketId, readonly LabelName[]>;

/** What a new ticket is linked to, read while holding its project's lock. */
export interface ProjectLinks {
  /** Those of the tickets asked for that the project has. */
  readonly ticketIds: ReadonlySet<TicketId>;
  /** Every label a ticket of the project has. */
  readonly labels: readonly LabelName[];
}

/** What storing a new ticket decided. */
export interface RecordedTicket {
  /** Its key, made from the number it got in its project (ADR 0057). */
  readonly key: TicketKey;
  /** Where its event landed in the organization's log: its consistency token. */
  readonly eventSeq: number;
}

/**
 * Tickets, inside one transaction of the organization that owns them: the transaction of the
 * write that also stores its idempotency record, so the ticket, its event and the record commit
 * together or not at all.
 */
export interface TicketStore {
  /**
   * Locks the project until the transaction ends, as every change of its blockers and labels does.
   * Only a ticket that has some from the start needs it.
   */
  lockLinks(
    projectId: ProjectId,
    ticketIds: readonly TicketId[],
  ): Promise<Result<ProjectLinks, ProjectNotFound>>;
  /**
   * Adds a new draft with the project's next number, its blockers and its labels, and appends its
   * event and its blockers', unless the organization
   * has no project with the ticket's project ID: then writes nothing and leaves the transaction
   * usable. Only a draft is accepted, because a ticket's status changes only through transitions
   * (architecture rule 1).
   */
  create(
    decision: TicketDecision<NewDraftTicket>,
    links: { readonly blockers: readonly BlockerAdded[]; readonly labels: readonly LabelName[] },
    traceId: string,
  ): Promise<Result<RecordedTicket, ProjectNotFound>>;
}

/**
 * The tickets whose run waits for a runner, each with the engines it waits for when no paired runner
 * has any of them (ADR 0043), or null when one does.
 */
export type WaitingTickets = ReadonlyMap<TicketId, readonly EngineName[] | null>;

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
  /** What each of those tickets waits for, read in the same snapshot. */
  readonly blockers: BlockerLists;
  /** What labels those tickets have, read in the same snapshot. */
  readonly labels: LabelLists;
  /** Those of them whose run waits for a runner, read in the same snapshot. */
  readonly waiting: WaitingTickets;
  /** The `seq` of the organization's latest event in the same snapshot, or 0 before its first. */
  readonly eventSeq: number;
}

/** One ticket, with the organization's event log position in the snapshot it was read in. */
export interface FoundTicket {
  readonly ticket: Ticket;
  /** The tickets it waits for, in id order. */
  readonly blockerIds: readonly TicketId[];
  readonly labels: readonly LabelName[];
  readonly waiting: WaitingTickets;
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

/** Who caused an event: a person, a part of crewboard, a runner or a run’s agent, by ID only (ADR 0009). */
export type HistoryActor =
  | { readonly kind: 'user'; readonly userId: UserId }
  | { readonly kind: 'system'; readonly component: string }
  | { readonly kind: 'runner'; readonly runnerId: RunnerId }
  | { readonly kind: 'agent'; readonly runId: RunId };

/** A stored event about a ticket, upcast to the latest version of its type (ADR 0010). */
export interface HistoryEvent {
  readonly id: EventId;
  readonly seq: number;
  /** The stored type name, such as `ticket.created`. */
  readonly type: string;
  readonly version: number;
  /** UTC, ISO 8601, to the millisecond. */
  readonly occurredAt: string;
  readonly actor: HistoryActor;
  /** The W3C trace ID of the request that caused it. */
  readonly traceId: string;
  /** Valid for the latest version of its type. IDs only, never names. */
  readonly payload: unknown;
  /** Set when a newer release wrote it in a form this one does not know: then `payload` is empty. */
  readonly isUnknown?: true;
}

/** Where a page of a ticket's history starts, and how long it is. */
export interface TicketHistoryRequest {
  /** The page holds events before this `seq`; without it, from the ticket's latest event. */
  readonly beforeSeq: number | undefined;
  readonly limit: number;
}

/** A page of a ticket's history, with the organization's event log position in its snapshot. */
export interface TicketHistorySnapshot {
  /** The events whose stored `ticket_id` is the ticket, newest first. */
  readonly events: readonly HistoryEvent[];
  readonly eventSeq: number;
}

/**
 * Reads a ticket's history, each call in its own read-only snapshot (ADR 0024), in which the
 * ticket is looked up too, so a missing ticket is told apart from one with no events.
 */
export interface TicketHistoryReader {
  read(
    orgId: OrgId,
    projectId: ProjectId,
    ticketId: TicketId,
    page: TicketHistoryRequest,
    signal: CancellationSignal,
  ): Promise<Result<TicketHistorySnapshot, ProjectNotFound | TicketNotFound>>;
}

/** A project's dependency edges and some of its tickets, read while holding its lock. */
export interface LockedProject {
  readonly edges: DependencyEdges;
  /** Those of the tickets asked for that the project has. */
  readonly tickets: ReadonlyMap<TicketId, Ticket>;
  /** The labels of those tickets. */
  readonly labels: LabelLists;
}

/** Where a blocker change's event landed in the organization's log: its consistency token. */
export interface RecordedBlockerChange {
  readonly eventSeq: number;
  /** A draft's next revision, so that an edit opened before is refused; undefined in other states. */
  readonly draftRevision: number | undefined;
}

/**
 * A project's blockers, inside one transaction of the organization that owns it: the write
 * route's, which also stores its idempotency record.
 */
export interface BlockerStore {
  /**
   * Locks the project until the transaction ends, so that a project's blocker changes happen one
   * after another and a cycle check always sees every edge committed before it (rule 5). Then
   * reads the project's edges and the tickets in `ticketIds` that it has. Refuses a project the
   * organization does not have, locking nothing.
   */
  lockProject(
    projectId: ProjectId,
    ticketIds: readonly TicketId[],
  ): Promise<Result<LockedProject, ProjectNotFound>>;
  /** Stores the edge the event names, appends the event and raises a draft's revision. */
  add(event: BlockerAdded, traceId: string): Promise<RecordedBlockerChange>;
  /** Deletes the edge the event names, appends the event and raises a draft's revision. */
  remove(event: BlockerRemoved, traceId: string): Promise<RecordedBlockerChange>;
  /** The `seq` of the organization's latest event, the token of a change that changed nothing. */
  latestEventSeq(): Promise<number>;
}
