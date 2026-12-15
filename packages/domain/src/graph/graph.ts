import {
  err,
  ok,
  type Brand,
  type DomainError,
  type Result,
  type TicketId,
} from '@crewboard/kernel';
import { TicketStatus } from '../ticket/ticket.ts';

/** Each ticket mapped to the tickets it depends on (its blockers). May contain cycles. */
export type DependencyEdges = ReadonlyMap<TicketId, ReadonlySet<TicketId>>;

/**
 * An acyclic dependency graph (rule 5). Only `emptyGraph`, `addDependency` and `removeDependency`
 * produce one, so a value of this type never holds a cycle.
 */
export type TicketGraph = Brand<DependencyEdges, 'TicketGraph'>;

/** A ticket cannot depend on itself. */
export interface SelfDependency extends DomainError<'SelfDependency'> {
  readonly ticketId: TicketId;
}

/** The dependency would close a cycle. */
export interface CycleDetected extends DomainError<'CycleDetected'> {
  /** The cycle the new edge would close: each ticket depends on the next, and the last is the first. */
  readonly cycle: readonly TicketId[];
}

/** A new dependency: `ticketId` cannot start until `blockerId` is done. */
export interface Dependency {
  readonly ticketId: TicketId;
  readonly blockerId: TicketId;
}

const noBlockers: ReadonlySet<TicketId> = new Set();

function asGraph(edges: DependencyEdges): TicketGraph {
  // Safe: called only by the functions that keep the graph acyclic.
  return edges as TicketGraph;
}

/** A graph with no dependencies. */
export function emptyGraph(): TicketGraph {
  return asGraph(new Map());
}

/**
 * Trusts stored edges as a graph once they are checked to hold no cycle. Writes only ever store
 * edges `addDependency` accepted, so a cycle here means the stored edges were changed some other
 * way, and the caller treats it as a fault.
 */
export function graphFromEdges(edges: DependencyEdges): Result<TicketGraph, CycleDetected> {
  const cycle = findCycle(edges);
  if (cycle !== undefined) {
    return err({
      code: 'CycleDetected',
      message: `The stored dependencies hold a cycle: ${cycle.join(' -> ')}.`,
      cycle,
    });
  }
  return ok(asGraph(edges));
}

/** The tickets that `ticketId` depends on directly. */
export function blockersOf(edges: DependencyEdges, ticketId: TicketId): ReadonlySet<TicketId> {
  return edges.get(ticketId) ?? noBlockers;
}

/** A shortest path from `from` to `to` following blockers, both ends included, if one exists. */
function findBlockerPath(
  edges: DependencyEdges,
  from: TicketId,
  to: TicketId,
): readonly TicketId[] | undefined {
  const cameFrom = new Map<TicketId, TicketId>();
  const visited = new Set<TicketId>([from]);
  const queue: TicketId[] = [from];
  // Iterating while pushing is intended: the array iterator visits entries added during the loop.
  for (const current of queue) {
    if (current === to) {
      const path: TicketId[] = [to];
      for (let node = cameFrom.get(to); node !== undefined; node = cameFrom.get(node)) {
        path.push(node);
      }
      return path.reverse();
    }
    for (const blocker of blockersOf(edges, current)) {
      if (!visited.has(blocker)) {
        visited.add(blocker);
        cameFrom.set(blocker, current);
        queue.push(blocker);
      }
    }
  }
  return undefined;
}

/**
 * Records that `ticketId` depends on `blockerId`, unless that would create a cycle. Adding a
 * dependency that already exists returns the same graph.
 */
export function addDependency(
  graph: TicketGraph,
  dependency: Dependency,
): Result<TicketGraph, SelfDependency | CycleDetected> {
  const { ticketId, blockerId } = dependency;
  if (ticketId === blockerId) {
    return err({
      code: 'SelfDependency',
      message: `Ticket ${ticketId} cannot depend on itself.`,
      ticketId,
    });
  }
  const blockers = blockersOf(graph, ticketId);
  if (blockers.has(blockerId)) {
    return ok(graph);
  }
  const pathBack = findBlockerPath(graph, blockerId, ticketId);
  if (pathBack !== undefined) {
    return err({
      code: 'CycleDetected',
      message: `Ticket ${ticketId} cannot depend on ${blockerId}: ${blockerId} already depends on it.`,
      cycle: [ticketId, ...pathBack],
    });
  }
  const next = new Map(graph);
  next.set(ticketId, new Set([...blockers, blockerId]));
  return ok(asGraph(next));
}

/** Removes a dependency. Removing one that does not exist returns the same graph. */
export function removeDependency(graph: TicketGraph, dependency: Dependency): TicketGraph {
  const { ticketId, blockerId } = dependency;
  const blockers = blockersOf(graph, ticketId);
  if (!blockers.has(blockerId)) {
    return graph;
  }
  const next = new Map(graph);
  const remaining = new Set(blockers);
  remaining.delete(blockerId);
  if (remaining.size === 0) {
    next.delete(ticketId);
  } else {
    next.set(ticketId, remaining);
  }
  return asGraph(next);
}

interface SearchFrame {
  readonly ticketId: TicketId;
  readonly blockers: Iterator<TicketId>;
}

/**
 * Finds a cycle in dependency edges, for example edges loaded from storage before they are trusted.
 * Returns the cycle (each ticket depends on the next, and the last is the first) or `undefined`.
 * The search is iterative, so a long chain cannot overflow the stack.
 */
export function findCycle(edges: DependencyEdges): readonly TicketId[] | undefined {
  const finished = new Set<TicketId>();
  for (const start of edges.keys()) {
    if (finished.has(start)) {
      continue;
    }
    const stack: SearchFrame[] = [{ ticketId: start, blockers: blockersOf(edges, start).values() }];
    const onPath = new Set<TicketId>([start]);
    for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
      const next = frame.blockers.next();
      if (next.done === true) {
        stack.pop();
        onPath.delete(frame.ticketId);
        finished.add(frame.ticketId);
        continue;
      }
      const blocker = next.value;
      if (onPath.has(blocker)) {
        const path = stack.map((entry) => entry.ticketId);
        return [...path.slice(path.indexOf(blocker)), blocker];
      }
      if (!finished.has(blocker)) {
        onPath.add(blocker);
        stack.push({ ticketId: blocker, blockers: blockersOf(edges, blocker).values() });
      }
    }
  }
  return undefined;
}

/**
 * The ready set: tickets in the Ready state whose blockers are all Done, in the order of
 * `statuses`. A blocker missing from `statuses` counts as not done.
 */
export function findReadyTickets(
  graph: TicketGraph,
  statuses: ReadonlyMap<TicketId, TicketStatus>,
): readonly TicketId[] {
  const ready: TicketId[] = [];
  for (const [ticketId, status] of statuses) {
    if (
      status === TicketStatus.Ready &&
      [...blockersOf(graph, ticketId)].every(
        (blockerId) => statuses.get(blockerId) === TicketStatus.Done,
      )
    ) {
      ready.push(ticketId);
    }
  }
  return ready;
}

/**
 * For every ticket in the graph, the number of tickets on the longest chain of dependents that
 * starts at it, itself included. A ticket nothing depends on has length 1, as does any ticket
 * outside the graph. Tickets with longer chains hold up more work, so they are scheduled first.
 */
export function criticalPathLengths(graph: TicketGraph): ReadonlyMap<TicketId, number> {
  const remainingDependents = new Map<TicketId, number>();
  for (const [ticketId, blockers] of graph) {
    remainingDependents.set(ticketId, remainingDependents.get(ticketId) ?? 0);
    for (const blockerId of blockers) {
      remainingDependents.set(blockerId, (remainingDependents.get(blockerId) ?? 0) + 1);
    }
  }
  const lengths = new Map<TicketId, number>();
  const queue: TicketId[] = [];
  for (const [ticketId, count] of remainingDependents) {
    lengths.set(ticketId, 1);
    if (count === 0) {
      queue.push(ticketId);
    }
  }
  // Reverse topological order: a ticket is processed only after all its dependents, so its
  // length is final. The graph is acyclic, so every ticket is reached.
  for (const ticketId of queue) {
    const length = lengths.get(ticketId) ?? 1;
    for (const blockerId of blockersOf(graph, ticketId)) {
      lengths.set(blockerId, Math.max(lengths.get(blockerId) ?? 1, length + 1));
      const remaining = (remainingDependents.get(blockerId) ?? 0) - 1;
      remainingDependents.set(blockerId, remaining);
      if (remaining === 0) {
        queue.push(blockerId);
      }
    }
  }
  return lengths;
}
