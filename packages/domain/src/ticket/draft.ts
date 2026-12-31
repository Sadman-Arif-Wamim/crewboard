// What a person can do to a draft written by hand (ADR 0058): edit it, and mark it Ready. Both name
// the revision they were decided on, so whoever comes second is told instead of overwriting.
import {
  err,
  ok,
  type Clock,
  type DomainError,
  type ProjectId,
  type Result,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import {
  decideAddBlocker,
  decideRemoveBlocker,
  type BlockerAdded,
  type BlockerRemoved,
} from '../graph/blockers.ts';
import {
  blockersOf,
  type CycleDetected,
  type SelfDependency,
  type TicketGraph,
} from '../graph/graph.ts';
import type { InvalidTransition } from './errors.ts';
import { parseTicketText, type InvalidTicketText, type TicketText } from './ticket-text.ts';
import { TicketStatus, type DraftTicket, type ReadyTicket, type Ticket } from './ticket.ts';
import { markReady, type TicketDecision, type TicketDeps } from './transitions.ts';

/**
 * What of a ticket a person can change, as `ticket.edited` names it. One more field needs a new version
 * of that event (ADR 0010).
 */
export const editedFields = [
  'title',
  'description',
  'lane',
  'acceptance_criteria',
  'blockers',
  'labels',
] as const;
export type EditedField = (typeof editedFields)[number];

/** Recorded when a person changes a ticket: which fields, and never what they hold (ADR 0009). */
export interface TicketEdited {
  readonly type: 'TicketEdited';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: {
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly editedBy: UserId;
    /** In the order of `editedFields`; never empty. */
    readonly fields: readonly EditedField[];
  };
}

/** The ticket is not a draft any more: an agent may be working from its text. */
export type TicketNotDraft = DomainError<'TicketNotDraft'>;
/** Someone else edited the ticket since the caller read it. */
export type TicketChanged = DomainError<'TicketChanged'>;

/** What an edit replaces: all of a draft's words, and everything it waits for. */
export interface DraftEdit extends TicketText {
  readonly blockerIds: readonly TicketId[];
  readonly expectedRevision: number;
  readonly editedBy: UserId;
}

/** What an edit decided. An edit that changes nothing is not stored and records no event. */
export type DraftEditDecision =
  | { readonly kind: 'unchanged'; readonly ticket: DraftTicket }
  | {
      readonly kind: 'changed';
      /** With the next revision. */
      readonly ticket: DraftTicket;
      /** The project's graph with the edit's edges. */
      readonly graph: TicketGraph;
      readonly edited: TicketEdited;
      readonly blockersRemoved: readonly BlockerRemoved[];
      readonly blockersAdded: readonly BlockerAdded[];
    };

export type EditDraftRefusal =
  TicketNotDraft | TicketChanged | InvalidTicketText | SelfDependency | CycleDetected;

const ticketChanged: TicketChanged = {
  code: 'TicketChanged',
  message: 'The ticket was changed since you read it. Read it again.',
};

/** The event of a person's change to `fields` of the ticket. */
export function ticketEdited(
  deps: { readonly clock: Clock },
  ticket: Pick<Ticket, 'id' | 'projectId'>,
  editedBy: UserId,
  fields: readonly EditedField[],
): TicketEdited {
  return {
    type: 'TicketEdited',
    version: 1,
    occurredAtEpochMs: deps.clock.nowEpochMs(),
    payload: { projectId: ticket.projectId, ticketId: ticket.id, editedBy, fields },
  };
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/**
 * Replaces a draft's words and blockers, if it still is a draft at the revision the person read.
 * `graph` is the project's, read under its lock. That every blocker is in the project is for the
 * caller to settle, under the same lock.
 */
export function editDraft(
  deps: { readonly clock: Clock },
  current: { readonly ticket: Ticket; readonly graph: TicketGraph },
  edit: DraftEdit,
): Result<DraftEditDecision, EditDraftRefusal> {
  const { ticket } = current;
  if (ticket.status !== TicketStatus.Draft) {
    return err({
      code: 'TicketNotDraft',
      message: `${ticket.key} is ${ticket.status}. Only a draft can be edited, because agents work from its text.`,
    });
  }
  if (ticket.revision !== edit.expectedRevision) {
    return err(ticketChanged);
  }
  const text = parseTicketText(edit);
  if (!text.ok) {
    return text;
  }

  let { graph } = current;
  const change = { projectId: ticket.projectId, ticketId: ticket.id, changedBy: edit.editedBy };
  const blockersRemoved: BlockerRemoved[] = [];
  const blockersAdded: BlockerAdded[] = [];
  // Removed first, so replacing one blocker by another is never refused for a cycle it ends.
  for (const blockerId of [...blockersOf(graph, ticket.id)].toSorted()) {
    if (!edit.blockerIds.includes(blockerId)) {
      const removed = decideRemoveBlocker(deps, graph, { ...change, blockerId });
      graph = removed.graph;
      if (removed.kind === 'changed') {
        blockersRemoved.push(removed.event);
      }
    }
  }
  for (const blockerId of edit.blockerIds) {
    const added = decideAddBlocker(deps, graph, { ...change, blockerId });
    if (!added.ok) {
      return added;
    }
    graph = added.value.graph;
    if (added.value.kind === 'changed') {
      blockersAdded.push(added.value.event);
    }
  }

  const { title, description, lane, acceptanceCriteria } = text.value;
  const isChanged: Readonly<Record<Exclude<EditedField, 'labels'>, boolean>> = {
    title: title !== ticket.title,
    description: description !== ticket.description,
    lane: lane !== ticket.lane,
    acceptance_criteria: !sameList(acceptanceCriteria, ticket.acceptanceCriteria),
    blockers: blockersRemoved.length > 0 || blockersAdded.length > 0,
  };
  const fields = editedFields.filter((field) => field !== 'labels' && isChanged[field]);
  if (fields.length === 0) {
    return ok({ kind: 'unchanged', ticket });
  }
  return ok({
    kind: 'changed',
    ticket: { ...ticket, ...text.value, revision: ticket.revision + 1 },
    graph,
    edited: ticketEdited(deps, ticket, edit.editedBy, fields),
    blockersRemoved,
    blockersAdded,
  });
}

/** Marks a draft Ready, if it still is at the revision the person read. */
export function markDraftReady(
  deps: TicketDeps,
  ticket: Ticket,
  input: { readonly expectedRevision: number },
): Result<TicketDecision<ReadyTicket>, InvalidTransition | TicketChanged> {
  const ready = markReady(deps, ticket);
  return ready.ok && ticket.revision !== input.expectedRevision ? err(ticketChanged) : ready;
}
