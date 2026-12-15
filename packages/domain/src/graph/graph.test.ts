import { TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { TicketStatus } from '../ticket/ticket.ts';
import {
  addDependency,
  blockersOf,
  criticalPathLengths,
  emptyGraph,
  findCycle,
  findReadyTickets,
  graphFromEdges,
  removeDependency,
  type Dependency,
  type DependencyEdges,
  type TicketGraph,
} from './graph.ts';

function anIdGenerator() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  return createSeededIdGenerator(clock, createSeededRandom(7));
}

/** Builds `count` distinct ticket IDs. */
function someTicketIds(count: number): readonly TicketId[] {
  const ids = anIdGenerator();
  return Array.from({ length: count }, () => TicketId.generate(ids));
}

const ids = anIdGenerator();
const a = TicketId.generate(ids);
const b = TicketId.generate(ids);
const c = TicketId.generate(ids);
const d = TicketId.generate(ids);
const e = TicketId.generate(ids);

/** Builds a graph from `[ticket, blocker]` pairs, failing the test if any pair is rejected. */
function aGraph(...pairs: readonly (readonly [TicketId, TicketId])[]): TicketGraph {
  return pairs.reduce((graph, [ticketId, blockerId]) => {
    const result = addDependency(graph, { ticketId, blockerId });
    if (!result.ok) {
      throw new Error(`The builder's dependency was rejected: ${result.error.code}`);
    }
    return result.value;
  }, emptyGraph());
}

function edges(...pairs: readonly (readonly [TicketId, TicketId])[]): DependencyEdges {
  const map = new Map<TicketId, Set<TicketId>>();
  for (const [ticketId, blockerId] of pairs) {
    map.set(ticketId, new Set([...(map.get(ticketId) ?? []), blockerId]));
  }
  return map;
}

function dependency(ticketId: TicketId, blockerId: TicketId): Dependency {
  return { ticketId, blockerId };
}

describe('ticket graph', () => {
  describe('emptyGraph', () => {
    it('has no dependencies', () => {
      expect(emptyGraph().size).toBe(0);
      expect(blockersOf(emptyGraph(), a).size).toBe(0);
    });
  });

  describe('addDependency', () => {
    it('records the blocker without changing the original graph', () => {
      const before = aGraph([a, b]);
      const result = addDependency(before, dependency(a, c));
      expect(result.ok && [...blockersOf(result.value, a)]).toEqual([b, c]);
      expect([...blockersOf(before, a)]).toEqual([b]);
    });

    it('returns the same graph when the dependency already exists', () => {
      const graph = aGraph([a, b]);
      const result = addDependency(graph, dependency(a, b));
      expect(result.ok && result.value).toBe(graph);
    });

    it('rejects a self-dependency with SelfDependency', () => {
      expect(addDependency(emptyGraph(), dependency(a, a))).toStrictEqual({
        ok: false,
        error: {
          code: 'SelfDependency',
          message: `Ticket ${a} cannot depend on itself.`,
          ticketId: a,
        },
      });
    });

    it('rejects an edge that would create a two-ticket cycle with CycleDetected', () => {
      expect(addDependency(aGraph([a, b]), dependency(b, a))).toStrictEqual({
        ok: false,
        error: {
          code: 'CycleDetected',
          message: `Ticket ${b} cannot depend on ${a}: ${a} already depends on it.`,
          cycle: [b, a, b],
        },
      });
    });

    it('rejects an edge that would close a longer cycle and names the whole cycle', () => {
      const result = addDependency(aGraph([a, b], [b, c]), dependency(c, a));
      expect(result.ok ? undefined : result.error).toMatchObject({
        code: 'CycleDetected',
        cycle: [c, a, b, c],
      });
    });

    it('names the shortest cycle when there are several', () => {
      const graph = aGraph([a, b], [b, c], [c, d], [a, d]);
      const result = addDependency(graph, dependency(d, a));
      expect(result.ok ? undefined : result.error).toMatchObject({ cycle: [d, a, d] });
    });

    it('accepts a diamond, which shares blockers without a cycle', () => {
      const result = addDependency(aGraph([a, b], [a, c], [b, d]), dependency(c, d));
      expect(result.ok && findCycle(result.value)).toBeUndefined();
    });
  });

  describe('removeDependency', () => {
    it('removes the blocker and keeps the others', () => {
      const before = aGraph([a, b], [a, c]);
      const after = removeDependency(before, dependency(a, b));
      expect([...blockersOf(after, a)]).toEqual([c]);
      expect([...blockersOf(before, a)]).toEqual([b, c]);
    });

    it('drops a ticket from the graph when its last blocker goes', () => {
      const after = removeDependency(aGraph([a, b], [c, d]), dependency(a, b));
      expect(after.has(a)).toBe(false);
      expect([...after.keys()]).toEqual([c]);
    });

    it('returns the same graph when the dependency does not exist', () => {
      const graph = aGraph([a, b]);
      expect(removeDependency(graph, dependency(a, c))).toBe(graph);
      expect(removeDependency(graph, dependency(c, a))).toBe(graph);
    });
  });

  describe('findCycle', () => {
    it('finds nothing in an empty graph or an acyclic one', () => {
      expect(findCycle(edges())).toBeUndefined();
      expect(findCycle(edges([a, b], [a, c], [b, d], [c, d], [d, e]))).toBeUndefined();
    });

    it('finds a ticket that depends on itself', () => {
      expect(findCycle(edges([a, a]))).toEqual([a, a]);
    });

    it('finds a cycle and lists it from where it starts', () => {
      expect(findCycle(edges([a, b], [b, c], [c, d], [d, b]))).toEqual([b, c, d, b]);
    });

    it('finds a cycle reached only after a finished branch', () => {
      expect(findCycle(edges([a, b], [c, b], [c, d], [d, c]))).toEqual([c, d, c]);
    });

    it('handles a chain far deeper than the call stack allows', () => {
      const ids = someTicketIds(20_000);
      const chain = new Map<TicketId, ReadonlySet<TicketId>>();
      ids.forEach((id, index) => {
        const next = ids[index + 1];
        if (next !== undefined) {
          chain.set(id, new Set([next]));
        }
      });
      expect(findCycle(chain)).toBeUndefined();
    });
  });

  describe('graphFromEdges', () => {
    it('trusts acyclic edges as a graph that keeps every dependency', () => {
      const stored = edges([a, b], [a, c], [b, d]);
      const graph = graphFromEdges(stored);
      expect(graph).toEqual({ ok: true, value: stored });
      const extended = graph.ok ? addDependency(graph.value, dependency(d, e)) : graph;
      expect(extended.ok).toBe(true);
    });

    it('refuses stored edges that hold a cycle, naming it', () => {
      expect(graphFromEdges(edges([a, b], [b, c], [c, a]))).toEqual({
        ok: false,
        error: {
          code: 'CycleDetected',
          message: `The stored dependencies hold a cycle: ${a} -> ${b} -> ${c} -> ${a}.`,
          cycle: [a, b, c, a],
        },
      });
    });
  });

  describe('findReadyTickets', () => {
    it('includes a ready ticket with no blockers', () => {
      expect(findReadyTickets(emptyGraph(), new Map([[a, TicketStatus.Ready]]))).toEqual([a]);
    });

    it('includes a ready ticket whose blockers are all done', () => {
      const statuses = new Map([
        [a, TicketStatus.Ready],
        [b, TicketStatus.Done],
        [c, TicketStatus.Done],
      ]);
      expect(findReadyTickets(aGraph([a, b], [a, c]), statuses)).toEqual([a]);
    });

    it('leaves out a ready ticket with a blocker that is not done', () => {
      const statuses = new Map([
        [a, TicketStatus.Ready],
        [b, TicketStatus.Done],
        [c, TicketStatus.InReview],
      ]);
      expect(findReadyTickets(aGraph([a, b], [a, c]), statuses)).toEqual([]);
    });

    it('treats a blocker with no known status as not done', () => {
      expect(findReadyTickets(aGraph([a, b]), new Map([[a, TicketStatus.Ready]]))).toEqual([]);
    });

    it.each(Object.values(TicketStatus).filter((status) => status !== TicketStatus.Ready))(
      'leaves out a ticket that is %s',
      (status) => {
        expect(findReadyTickets(emptyGraph(), new Map([[a, status]]))).toEqual([]);
      },
    );

    it('keeps the order of the statuses it was given', () => {
      const statuses = new Map([
        [c, TicketStatus.Ready],
        [a, TicketStatus.Ready],
        [b, TicketStatus.Ready],
      ]);
      expect(findReadyTickets(emptyGraph(), statuses)).toEqual([c, a, b]);
    });
  });

  describe('criticalPathLengths', () => {
    it('is empty for an empty graph', () => {
      expect(criticalPathLengths(emptyGraph()).size).toBe(0);
    });

    it('counts the tickets on a chain of dependents', () => {
      expect(criticalPathLengths(aGraph([a, b], [b, c]))).toEqual(
        new Map([
          [a, 1],
          [b, 2],
          [c, 3],
        ]),
      );
    });

    it('takes the longest of several chains', () => {
      const lengths = criticalPathLengths(aGraph([a, e], [b, e], [c, b], [d, c]));
      expect(lengths).toEqual(
        new Map([
          [a, 1],
          [b, 3],
          [c, 2],
          [d, 1],
          [e, 4],
        ]),
      );
    });

    it('counts a diamond once along its longest side', () => {
      const lengths = criticalPathLengths(aGraph([a, b], [a, c], [b, d], [c, d]));
      expect(lengths.get(d)).toBe(3);
    });
  });
});
