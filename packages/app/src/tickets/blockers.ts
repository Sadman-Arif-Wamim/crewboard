import {
  blockersOf,
  decideAddBlocker,
  decideRemoveBlocker,
  graphFromEdges,
  type BlockerChange,
  type BlockerDecision,
  type CycleDetected,
  type LabelName,
  type SelfDependency,
  type Ticket,
  type TicketGraph,
} from '@crewboard/domain';
import {
  err,
  ok,
  type Clock,
  type ProjectId,
  type Result,
  type TicketId,
  type UserId,
} from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import {
  missingTicket,
  type BlockerStore,
  type RecordedBlockerChange,
  type TicketNotFound,
} from './ports.ts';

export interface BlockerDeps {
  readonly clock: Clock;
  /** Inside a transaction of the organization that owns the project. */
  readonly store: BlockerStore;
  readonly tracer: Tracer;
}

export interface BlockerInput {
  readonly projectId: ProjectId;
  /** The ticket that waits. */
  readonly ticketId: TicketId;
  /** The ticket it waits for. */
  readonly blockerId: TicketId;
  readonly changedBy: UserId;
  /** The W3C trace ID of the request, recorded on the event. */
  readonly traceId: string;
}

/** The ticket after the change, with everything it now waits for. */
export interface ChangedBlockers {
  readonly ticket: Ticket;
  /** In id order. */
  readonly blockerIds: readonly TicketId[];
  readonly labels: readonly LabelName[];
  /** The seq of the change's event, or the organization's latest when nothing changed. */
  readonly eventSeq: number;
}

export type AddBlockerFailure = ProjectNotFound | TicketNotFound | SelfDependency | CycleDetected;
export type RemoveBlockerFailure = ProjectNotFound | TicketNotFound;

/**
 * Locks the project, checks both tickets are in it, then decides on the project's graph and
 * records the change, all in the caller's transaction: so two changes that together would close
 * a cycle can never both pass the check (rule 5).
 */
async function changeBlockers<Event, Refusal>(
  deps: BlockerDeps,
  input: BlockerInput,
  decide: (graph: TicketGraph, change: BlockerChange) => Result<BlockerDecision<Event>, Refusal>,
  record: (event: Event) => Promise<RecordedBlockerChange>,
): Promise<Result<ChangedBlockers, ProjectNotFound | TicketNotFound | Refusal>> {
  const { projectId, ticketId, blockerId, changedBy } = input;
  const locked = await deps.store.lockProject(projectId, [ticketId, blockerId]);
  if (!locked.ok) {
    return locked;
  }
  const ticket = locked.value.tickets.get(ticketId);
  if (ticket === undefined) {
    return err(missingTicket(ticketId));
  }
  if (!locked.value.tickets.has(blockerId)) {
    return err(missingTicket(blockerId));
  }
  const graph = graphFromEdges(locked.value.edges);
  if (!graph.ok) {
    // Every stored edge passed the check under this lock, so a cycle is a fault, not a refusal.
    throw new Error(graph.error.message);
  }
  const decision = decide(graph.value, { projectId, ticketId, blockerId, changedBy });
  if (!decision.ok) {
    return decision;
  }
  const { eventSeq, draftRevision } =
    decision.value.kind === 'changed'
      ? await record(decision.value.event)
      : { eventSeq: await deps.store.latestEventSeq(), draftRevision: undefined };
  const blockerIds = [...blockersOf(decision.value.graph, ticketId)].toSorted();
  const labels = locked.value.labels.get(ticketId) ?? [];
  const revision = draftRevision ?? ticket.revision;
  return ok({ ticket: { ...ticket, revision }, blockerIds, labels, eventSeq });
}

/**
 * Makes a ticket wait for another ticket of the same project, as a member of its organization.
 * Adding a blocker the ticket already waits for changes nothing and records no event.
 */
export function addBlocker(
  deps: BlockerDeps,
  input: BlockerInput,
): Promise<Result<ChangedBlockers, AddBlockerFailure>> {
  return inUseCaseSpan(deps.tracer, 'addBlocker', () =>
    changeBlockers(
      deps,
      input,
      (graph, change) => decideAddBlocker(deps, graph, change),
      (event) => deps.store.add(event, input.traceId),
    ),
  );
}

/**
 * Stops a ticket waiting for another, as a member of its organization. Removing a blocker the
 * ticket does not wait for changes nothing and records no event.
 */
export function removeBlocker(
  deps: BlockerDeps,
  input: BlockerInput,
): Promise<Result<ChangedBlockers, RemoveBlockerFailure>> {
  return inUseCaseSpan(deps.tracer, 'removeBlocker', () =>
    changeBlockers(
      deps,
      input,
      (graph, change) => ok(decideRemoveBlocker(deps, graph, change)),
      (event) => deps.store.remove(event, input.traceId),
    ),
  );
}
