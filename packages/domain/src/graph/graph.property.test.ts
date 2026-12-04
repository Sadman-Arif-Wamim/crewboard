import { TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TicketStatus } from '../ticket/ticket.ts';
import {
  addDependency,
  blockersOf,
  criticalPathLengths,
  emptyGraph,
  findCycle,
  findReadyTickets,
  removeDependency,
  type DependencyEdges,
  type TicketGraph,
} from './graph.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const idGenerator = createSeededIdGenerator(clock, createSeededRandom(11));
/** A small pool, so random operations often collide and form long chains and near-cycles. */
const ticketIds: readonly TicketId[] = Array.from({ length: 8 }, () =>
  TicketId.generate(idGenerator),
);

const aTicketId = fc.constantFrom(...ticketIds);

interface Operation {
  readonly kind: 'add' | 'remove';
  readonly ticketId: TicketId;
  readonly blockerId: TicketId;
}

const anOperation: fc.Arbitrary<Operation> = fc.record({
  kind: fc.constantFrom('add', 'remove'),
  ticketId: aTicketId,
  blockerId: aTicketId,
});

const someOperations = fc.array(anOperation, { maxLength: 60 });

/** Applies operations in order, keeping accepted additions and ignoring rejected ones. */
function graphFrom(operations: readonly Operation[]): TicketGraph {
  return operations.reduce<TicketGraph>((graph, { kind, ticketId, blockerId }) => {
    if (kind === 'remove') {
      return removeDependency(graph, { ticketId, blockerId });
    }
    const result = addDependency(graph, { ticketId, blockerId });
    return result.ok ? result.value : graph;
  }, emptyGraph());
}

function withEdge(
  graph: DependencyEdges,
  ticketId: TicketId,
  blockerId: TicketId,
): DependencyEdges {
  const next = new Map(graph);
  next.set(ticketId, new Set([...blockersOf(graph, ticketId), blockerId]));
  return next;
}

const someStatuses = fc
  .array(fc.option(fc.constantFrom(...Object.values(TicketStatus)), { nil: undefined }), {
    minLength: ticketIds.length,
    maxLength: ticketIds.length,
  })
  .map((statuses) => {
    const known = new Map<TicketId, TicketStatus>();
    statuses.forEach((status, index) => {
      const ticketId = ticketIds[index];
      if (status !== undefined && ticketId !== undefined) {
        known.set(ticketId, status);
      }
    });
    return known;
  });

describe('ticket graph properties', () => {
  it('accepts an insertion exactly when the result has no cycle', () => {
    fc.assert(
      fc.property(someOperations, aTicketId, aTicketId, (operations, ticketId, blockerId) => {
        const graph = graphFrom(operations);
        const result = addDependency(graph, { ticketId, blockerId });
        const wouldCycle = findCycle(withEdge(graph, ticketId, blockerId)) !== undefined;
        expect(result.ok).toBe(!wouldCycle);
        if (result.ok) {
          expect(findCycle(result.value)).toBeUndefined();
          expect(blockersOf(result.value, ticketId).has(blockerId)).toBe(true);
        }
      }),
    );
  });

  it('never creates a cycle, whatever sequence of operations is accepted', () => {
    fc.assert(
      fc.property(someOperations, (operations) => {
        expect(findCycle(graphFrom(operations))).toBeUndefined();
      }),
    );
  });

  it('reports a cycle that really exists once the rejected edge is added', () => {
    fc.assert(
      fc.property(someOperations, aTicketId, aTicketId, (operations, ticketId, blockerId) => {
        const graph = graphFrom(operations);
        const result = addDependency(graph, { ticketId, blockerId });
        if (result.ok || result.error.code !== 'CycleDetected') {
          return;
        }
        const { cycle } = result.error;
        const extended = withEdge(graph, ticketId, blockerId);
        expect(cycle[0]).toBe(ticketId);
        expect(cycle.at(-1)).toBe(ticketId);
        cycle.slice(1).forEach((next, index) => {
          const previous = cycle[index];
          expect(previous !== undefined && blockersOf(extended, previous).has(next)).toBe(true);
        });
      }),
    );
  });

  it('never puts a ticket with an unfinished blocker in the ready set', () => {
    fc.assert(
      fc.property(someOperations, someStatuses, (operations, statuses) => {
        const graph = graphFrom(operations);
        const ready = new Set(findReadyTickets(graph, statuses));
        for (const ticketId of ticketIds) {
          const isReady =
            statuses.get(ticketId) === TicketStatus.Ready &&
            [...blockersOf(graph, ticketId)].every(
              (blockerId) => statuses.get(blockerId) === TicketStatus.Done,
            );
          expect(ready.has(ticketId)).toBe(isReady);
        }
      }),
    );
  });

  it('gives every blocker a longer critical path than each ticket it blocks', () => {
    fc.assert(
      fc.property(someOperations, (operations) => {
        const graph = graphFrom(operations);
        const lengths = criticalPathLengths(graph);
        for (const [ticketId, blockers] of graph) {
          const length = lengths.get(ticketId) ?? 0;
          expect(length).toBeGreaterThanOrEqual(1);
          for (const blockerId of blockers) {
            expect(lengths.get(blockerId) ?? 0).toBeGreaterThan(length);
          }
        }
      }),
    );
  });
});
