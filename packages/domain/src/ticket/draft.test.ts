import { TicketId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { blockersOf, graphFromEdges, type TicketGraph } from '../graph/graph.ts';
import { aTicketIn } from '../test-builders.ts';
import { editDraft, markDraftReady, type DraftEdit, type DraftEditDecision } from './draft.ts';
import { TicketStatus, type Ticket } from './ticket.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(58));
const deps = { clock, ids };
const editedBy = UserId.generate(ids);
const now = clock.nowEpochMs();

function graphOf(edges: ReadonlyMap<TicketId, ReadonlySet<TicketId>> = new Map()): TicketGraph {
  const graph = graphFromEdges(edges);
  if (!graph.ok) {
    throw new Error(graph.error.message);
  }
  return graph.value;
}

/** An edit that changes nothing of the ticket, but for `changes`. */
function editOf(ticket: Ticket, changes: Partial<DraftEdit> = {}): DraftEdit {
  return {
    title: ticket.title,
    description: ticket.description,
    lane: ticket.lane,
    acceptanceCriteria: ticket.acceptanceCriteria,
    blockerIds: [],
    expectedRevision: ticket.revision,
    editedBy,
    ...changes,
  };
}

function changed(result: ReturnType<typeof editDraft>) {
  if (!result.ok || result.value.kind !== 'changed') {
    throw new Error(`Expected a change, got ${JSON.stringify(result)}.`);
  }
  return result.value satisfies DraftEditDecision;
}

describe('editDraft', () => {
  const draft = aTicketIn(deps, 'Draft');

  it('replaces every field, raises the revision and names what changed', () => {
    const blocker = TicketId.generate(ids);
    const decision = changed(
      editDraft(
        deps,
        { ticket: draft, graph: graphOf() },
        editOf(draft, {
          title: ' Answer health checks ',
          description: 'New words.',
          lane: 'infra',
          acceptanceCriteria: ['It answers 200. '],
          blockerIds: [blocker, blocker],
        }),
      ),
    );
    expect(decision.ticket).toEqual({
      ...draft,
      title: 'Answer health checks',
      description: 'New words.',
      lane: 'infra',
      acceptanceCriteria: ['It answers 200.'],
      revision: 2,
    });
    const { id: ticketId, projectId } = draft;
    expect(decision.edited).toEqual({
      type: 'TicketEdited',
      version: 1,
      occurredAtEpochMs: now,
      payload: {
        ...{ projectId, ticketId, editedBy },
        fields: ['title', 'description', 'lane', 'acceptance_criteria', 'blockers'],
      },
    });
    expect(decision.blockersAdded.map(({ payload }) => payload)).toEqual([
      { projectId, ticketId, blockerId: blocker, changedBy: editedBy },
    ]);
    expect([...blockersOf(decision.graph, ticketId)]).toEqual([blocker]);
  });

  it.each([
    ['title', { title: 'Another' }],
    ['description', { description: '' }],
    ['lane', { lane: 'docs' }],
    ['acceptance_criteria', { acceptanceCriteria: ['One.'] }],
  ])('names %s alone when nothing else changed', (field, changes) => {
    const decision = changed(
      editDraft(deps, { ticket: draft, graph: graphOf() }, editOf(draft, changes)),
    );
    expect(decision.edited.payload.fields).toEqual([field]);
  });

  it('counts criteria in another order as a change', () => {
    const { ticket } = changed(
      editDraft(
        deps,
        { ticket: draft, graph: graphOf() },
        editOf(draft, { acceptanceCriteria: ['One.', 'Two.'] }),
      ),
    );
    const again = editDraft(
      deps,
      { ticket, graph: graphOf() },
      editOf(ticket, { acceptanceCriteria: ['Two.', 'One.'] }),
    );
    expect(changed(again).ticket.revision).toBe(3);
  });

  it('decides nothing when nothing changed', () => {
    const blockerId = TicketId.generate(ids);
    const graph = graphOf(new Map([[draft.id, new Set([blockerId])]]));
    expect(
      editDraft(deps, { ticket: draft, graph }, editOf(draft, { blockerIds: [blockerId] })),
    ).toEqual({ ok: true, value: { kind: 'unchanged', ticket: draft } });
  });

  it('removes the blockers it leaves out before it adds new ones', () => {
    const [old, next] = [TicketId.generate(ids), TicketId.generate(ids)];
    // `next` waits for the draft through `old`'s place only: the draft waits for `old` today.
    const graph = graphOf(new Map([[draft.id, new Set([old])]]));
    const decision = changed(
      editDraft(deps, { ticket: draft, graph }, editOf(draft, { blockerIds: [next] })),
    );
    expect(decision.blockersRemoved.map(({ payload }) => payload.blockerId)).toEqual([old]);
    expect(decision.blockersAdded.map(({ payload }) => payload.blockerId)).toEqual([next]);
    expect(decision.edited.payload.fields).toEqual(['blockers']);
  });

  it('refuses a blocker that waits for the draft, and the draft itself', () => {
    const waiting = TicketId.generate(ids);
    const graph = graphOf(new Map([[waiting, new Set([draft.id])]]));
    expect(
      editDraft(deps, { ticket: draft, graph }, editOf(draft, { blockerIds: [waiting] })),
    ).toMatchObject({ ok: false, error: { code: 'CycleDetected' } });
    expect(
      editDraft(deps, { ticket: draft, graph }, editOf(draft, { blockerIds: [draft.id] })),
    ).toMatchObject({ ok: false, error: { code: 'SelfDependency' } });
  });

  it.each([
    ['InvalidName', { title: ' ' }],
    ['InvalidTicketDescription', { description: '\u0000' }],
    ['UnknownLane', { lane: 'qa' }],
    ['InvalidAcceptanceCriteria', { acceptanceCriteria: ['One\nTwo'] }],
  ])('refuses with %s', (code, changes) => {
    expect(
      editDraft(deps, { ticket: draft, graph: graphOf() }, editOf(draft, changes)),
    ).toMatchObject({ ok: false, error: { code } });
  });

  it.each([0, 2, -1])('refuses revision %i of a draft at 1', (expectedRevision) => {
    expect(
      editDraft(deps, { ticket: draft, graph: graphOf() }, editOf(draft, { expectedRevision })),
    ).toMatchObject({ ok: false, error: { code: 'TicketChanged' } });
  });

  it.each(Object.values(TicketStatus).filter((status) => status !== 'Draft'))(
    'refuses a ticket that is %s, even at its revision',
    (status) => {
      const ticket = aTicketIn(deps, status);
      expect(
        editDraft(deps, { ticket, graph: graphOf() }, editOf(ticket, { title: 'Another' })),
      ).toMatchObject({ ok: false, error: { code: 'TicketNotDraft' } });
    },
  );
});

describe('markDraftReady', () => {
  const draft = aTicketIn(deps, 'Draft');

  it('moves the draft to Ready with the event a planned ticket has', () => {
    expect(markDraftReady(deps, draft, { expectedRevision: 1 })).toEqual({
      ok: true,
      value: {
        ticket: { ...draft, status: 'Ready', readyAtEpochMs: now },
        events: [
          {
            type: 'TicketMarkedReady',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: draft.id },
          },
        ],
      },
    });
  });

  it('refuses a draft that was edited since', () => {
    expect(markDraftReady(deps, { ...draft, revision: 2 }, { expectedRevision: 1 })).toMatchObject({
      ok: false,
      error: { code: 'TicketChanged' },
    });
  });

  it('refuses a ticket that is not a draft', () => {
    expect(markDraftReady(deps, aTicketIn(deps, 'Ready'), { expectedRevision: 1 })).toMatchObject({
      ok: false,
      error: { code: 'InvalidTransition' },
    });
  });
});
