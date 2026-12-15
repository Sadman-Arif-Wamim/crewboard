import {
  ok,
  type Clock,
  type ProjectId,
  type Result,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import {
  addDependency,
  blockersOf,
  removeDependency,
  type CycleDetected,
  type SelfDependency,
  type TicketGraph,
} from './graph.ts';

/** Which edge a blocker change is about, and who made it. */
export interface BlockerChange {
  readonly projectId: ProjectId;
  /** The ticket that waits. */
  readonly ticketId: TicketId;
  /** The ticket it waits for. */
  readonly blockerId: TicketId;
  readonly changedBy: UserId;
}

interface BlockerEventOf<Type extends string> {
  readonly type: Type;
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  /** IDs only, like every payload (ADR 0009). */
  readonly payload: BlockerChange;
}

/** Recorded when a ticket starts waiting for another. */
export type BlockerAdded = BlockerEventOf<'BlockerAdded'>;
/** Recorded when a ticket stops waiting for another. */
export type BlockerRemoved = BlockerEventOf<'BlockerRemoved'>;

/**
 * What a blocker change decided: the project's graph after it and the event to record, or that
 * the graph already was that way, so nothing is written and no event recorded.
 */
export type BlockerDecision<Event> =
  | { readonly kind: 'changed'; readonly graph: TicketGraph; readonly event: Event }
  | { readonly kind: 'unchanged'; readonly graph: TicketGraph };

/**
 * Decides adding `blockerId` to the tickets `ticketId` waits for, in the project's current graph:
 * refused if it would make the ticket wait for itself or close a cycle (rule 5). Whether both
 * tickets are in the project is for the caller to settle, holding the project's lock.
 */
export function decideAddBlocker(
  deps: { readonly clock: Clock },
  graph: TicketGraph,
  change: BlockerChange,
): Result<BlockerDecision<BlockerAdded>, SelfDependency | CycleDetected> {
  const added = addDependency(graph, { ticketId: change.ticketId, blockerId: change.blockerId });
  if (!added.ok) {
    return added;
  }
  if (blockersOf(graph, change.ticketId).has(change.blockerId)) {
    return ok({ kind: 'unchanged', graph });
  }
  return ok({
    kind: 'changed',
    graph: added.value,
    event: {
      type: 'BlockerAdded',
      version: 1,
      occurredAtEpochMs: deps.clock.nowEpochMs(),
      payload: change,
    },
  });
}

/** Decides removing `blockerId` from the tickets `ticketId` waits for. Never refused. */
export function decideRemoveBlocker(
  deps: { readonly clock: Clock },
  graph: TicketGraph,
  change: BlockerChange,
): BlockerDecision<BlockerRemoved> {
  if (!blockersOf(graph, change.ticketId).has(change.blockerId)) {
    return { kind: 'unchanged', graph };
  }
  return {
    kind: 'changed',
    graph: removeDependency(graph, { ticketId: change.ticketId, blockerId: change.blockerId }),
    event: {
      type: 'BlockerRemoved',
      version: 1,
      occurredAtEpochMs: deps.clock.nowEpochMs(),
      payload: change,
    },
  };
}
