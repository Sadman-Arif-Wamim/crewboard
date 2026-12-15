import { ProjectId, TicketId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { decideAddBlocker, decideRemoveBlocker, type BlockerChange } from './blockers.ts';
import { addDependency, blockersOf, emptyGraph, type TicketGraph } from './graph.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(11));
const projectId = ProjectId.generate(ids);
const changedBy = UserId.generate(ids);
const a = TicketId.generate(ids);
const b = TicketId.generate(ids);
const c = TicketId.generate(ids);

function change(ticketId: TicketId, blockerId: TicketId): BlockerChange {
  return { projectId, ticketId, blockerId, changedBy };
}

/** A graph in which each `[ticket, blocker]` pair is a dependency. */
function aGraph(...pairs: readonly (readonly [TicketId, TicketId])[]): TicketGraph {
  return pairs.reduce((graph, [ticketId, blockerId]) => {
    const result = addDependency(graph, { ticketId, blockerId });
    if (!result.ok) {
      throw new Error(`The builder's dependency was rejected: ${result.error.code}`);
    }
    return result.value;
  }, emptyGraph());
}

describe('decideAddBlocker', () => {
  it('adds the blocker and records BlockerAdded at the clock’s time, with IDs only', () => {
    const decision = decideAddBlocker({ clock }, aGraph([a, c]), change(a, b));
    expect(decision).toEqual({
      ok: true,
      value: {
        kind: 'changed',
        graph: expect.anything() as unknown,
        event: {
          type: 'BlockerAdded',
          version: 1,
          occurredAtEpochMs: 1_800_000_000_000,
          payload: change(a, b),
        },
      },
    });
    expect(decision.ok && [...blockersOf(decision.value.graph, a)]).toEqual([c, b]);
  });

  it('changes nothing and records nothing when the ticket already waits for the blocker', () => {
    const graph = aGraph([a, b]);
    expect(decideAddBlocker({ clock }, graph, change(a, b))).toEqual({
      ok: true,
      value: { kind: 'unchanged', graph },
    });
  });

  it('refuses a ticket waiting for itself with SelfDependency', () => {
    expect(decideAddBlocker({ clock }, emptyGraph(), change(a, a))).toMatchObject({
      ok: false,
      error: { code: 'SelfDependency', ticketId: a },
    });
  });

  it('refuses a blocker that would close a cycle with CycleDetected, naming it', () => {
    expect(decideAddBlocker({ clock }, aGraph([b, c], [c, a]), change(a, b))).toMatchObject({
      ok: false,
      error: { code: 'CycleDetected', cycle: [a, b, c, a] },
    });
  });
});

describe('decideRemoveBlocker', () => {
  it('removes the blocker and records BlockerRemoved at the clock’s time', () => {
    const decision = decideRemoveBlocker({ clock }, aGraph([a, b], [a, c]), change(a, b));
    expect(decision).toMatchObject({
      kind: 'changed',
      event: {
        type: 'BlockerRemoved',
        version: 1,
        occurredAtEpochMs: 1_800_000_000_000,
        payload: change(a, b),
      },
    });
    expect([...blockersOf(decision.graph, a)]).toEqual([c]);
  });

  it('changes nothing and records nothing when the ticket does not wait for the blocker', () => {
    const graph = aGraph([b, a]);
    expect(decideRemoveBlocker({ clock }, graph, change(a, b))).toEqual({
      kind: 'unchanged',
      graph,
    });
  });
});
