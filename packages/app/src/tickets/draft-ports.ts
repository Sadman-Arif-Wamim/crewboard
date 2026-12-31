import type {
  BlockerAdded,
  BlockerRemoved,
  DependencyEdges,
  DraftTicket,
  LabelName,
  ReadyTicket,
  Ticket,
  TicketDecision,
  TicketEdited,
} from '@crewboard/domain';
import type { ProjectId, Result, TicketId, UserId } from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import type { ProjectLinks, TicketNotFound } from './ports.ts';

/** A ticket after a person's change, with what it is linked to. */
export interface ChangedTicket {
  readonly ticket: Ticket;
  /** In id order. */
  readonly blockerIds: readonly TicketId[];
  /** In the order they are shown. */
  readonly labels: readonly LabelName[];
  /** The seq of the change's last event, or the organization's latest when nothing changed. */
  readonly eventSeq: number;
}

/** A ticket locked for a change, with its links. */
export type LockedTicket = Omit<ChangedTicket, 'eventSeq'>;

/** A ticket locked for an edit, under its project's lock. */
export interface LockedDraft extends LockedTicket {
  /** The project's whole graph. */
  readonly edges: DependencyEdges;
  /** Those of the blockers asked for that the project has. */
  readonly known: ReadonlySet<TicketId>;
}

/** Everything one edit writes. */
export interface EditedDraft {
  readonly ticket: DraftTicket;
  readonly edited: TicketEdited;
  readonly blockersRemoved: readonly BlockerRemoved[];
  readonly blockersAdded: readonly BlockerAdded[];
}

/**
 * Drafts, inside one transaction of the organization that owns them: the write route's, which also
 * stores its idempotency record.
 *
 * Locks are taken in one order everywhere: project, ticket, event log. Nothing takes a ticket and then
 * its project.
 */
export interface DraftStore {
  /** Locks the project, then the ticket, and reads what an edit is decided on. */
  lockForEdit(
    projectId: ProjectId,
    ticketId: TicketId,
    blockerIds: readonly TicketId[],
  ): Promise<Result<LockedDraft, ProjectNotFound | TicketNotFound>>;
  /** Replaces the draft's text and blockers, and appends their events. */
  saveEdit(edit: EditedDraft, traceId: string): Promise<{ readonly eventSeq: number }>;
  /** Whether the project's repository is ready to work in; undefined if there is no project. */
  repositoryReady(projectId: ProjectId): Promise<boolean | undefined>;
  /** Locks the ticket alone. */
  lockTicket(
    projectId: ProjectId,
    ticketId: TicketId,
  ): Promise<Result<LockedTicket, TicketNotFound>>;
  /** Moves the draft to Ready and appends its event, whose actor is the person. */
  saveReady(
    decision: TicketDecision<ReadyTicket>,
    readiedBy: UserId,
    traceId: string,
  ): Promise<{ readonly eventSeq: number }>;
  /** The `seq` of the organization's latest event, the token of a change that changed nothing. */
  latestEventSeq(): Promise<number>;
}

/** A project's labels, inside one transaction of the organization that owns it. */
export interface LabelStore {
  /** Locks the project, then reads the ticket and every label in use. */
  lockLabels(
    projectId: ProjectId,
    ticketId: TicketId,
  ): Promise<
    Result<
      { readonly ticket: LockedTicket; readonly project: ProjectLinks['labels'] },
      ProjectNotFound | TicketNotFound
    >
  >;
  /** Puts the label on the event's ticket, making it if the project has none such. */
  add(
    label: LabelName,
    event: TicketEdited,
    traceId: string,
  ): Promise<{ readonly eventSeq: number }>;
  /** Takes the label off the event's ticket, and away if no other ticket has it. */
  remove(
    label: LabelName,
    event: TicketEdited,
    traceId: string,
  ): Promise<{ readonly eventSeq: number }>;
  latestEventSeq(): Promise<number>;
}
