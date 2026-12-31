import { describe, expect, it } from 'vitest';
import type { Ticket } from './api.ts';
import { describeMoves, maxMovesNamed, movesBetween, withTickets } from './live-board.ts';

const createdAt = '2027-01-15T08:00:00.000Z';

function aTicket(id: string, status: 'draft' | 'ready' | 'done', title = `Ticket ${id}`): Ticket {
  const base = {
    id,
    key: `DEMO-${id.slice(1)}`,
    project_id: 'project-1',
    title,
    description: '',
    lane: 'backend' as const,
    created_at: createdAt,
    acceptance_criteria: [],
    labels: [],
    revision: 1,
    blocker_ids: [],
  };
  switch (status) {
    case 'draft':
      return { status, ...base };
    case 'ready':
      return { status, ...base, ready_at: createdAt };
    case 'done':
      return { status, ...base, approved_by: 'user-1', done_at: createdAt };
  }
}

const columnName = (status: string) => `column ${status}`;

describe('withTickets', () => {
  const snapshot = { seq: 12, tickets: [aTicket('t1', 'draft'), aTicket('t3', 'draft')] };

  it('replaces a ticket where it was and keeps the seq', () => {
    const moved = aTicket('t1', 'ready');
    expect(withTickets(snapshot, [{ id: 't1', ticket: moved }])).toEqual({
      seq: 12,
      tickets: [moved, snapshot.tickets[1]],
    });
  });

  it('adds a new ticket in ID order', () => {
    const added = aTicket('t2', 'draft');
    expect(
      withTickets(snapshot, [{ id: 't2', ticket: added }]).tickets.map(({ id }) => id),
    ).toEqual(['t1', 't2', 't3']);
  });

  it('removes a ticket the project no longer has, and ignores one it never had', () => {
    expect(
      withTickets(snapshot, [
        { id: 't1', ticket: null },
        { id: 't9', ticket: null },
      ]).tickets.map(({ id }) => id),
    ).toEqual(['t3']);
  });

  it('leaves the snapshot it was given unchanged', () => {
    const before = structuredClone(snapshot);
    withTickets(snapshot, [{ id: 't1', ticket: aTicket('t1', 'done') }]);
    expect(snapshot).toEqual(before);
  });
});

describe('movesBetween', () => {
  it('lists the tickets whose state changed, with their new state', () => {
    const before = [aTicket('t1', 'draft', 'Add login'), aTicket('t2', 'draft')];
    const after = [aTicket('t1', 'ready', 'Add login'), aTicket('t2', 'draft')];
    expect(movesBetween(before, after)).toEqual([
      { key: 'DEMO-1', title: 'Add login', to: 'ready' },
    ]);
  });

  it('does not count a new or removed ticket as a move', () => {
    expect(movesBetween([aTicket('t1', 'draft')], [aTicket('t2', 'done')])).toEqual([]);
  });
});

describe('describeMoves', () => {
  it('says nothing when nothing moved', () => {
    expect(describeMoves([], columnName)).toBeUndefined();
  });

  it('names each moved ticket and its new column', () => {
    expect(
      describeMoves(
        [
          { key: 'DEMO-1', title: 'Add login', to: 'ready' },
          { key: 'DEMO-2', title: 'Log requests', to: 'done' },
        ],
        columnName,
      ),
    ).toBe('DEMO-1 “Add login” moved to column ready. DEMO-2 “Log requests” moved to column done.');
  });

  it(`counts more than ${String(maxMovesNamed)} moves instead of naming them`, () => {
    const moves = Array.from({ length: maxMovesNamed + 1 }, (_, index) => ({
      key: `DEMO-${String(index)}`,
      title: `Ticket ${String(index)}`,
      to: 'done' as const,
    }));
    expect(describeMoves(moves, columnName)).toBe(`${String(maxMovesNamed + 1)} tickets moved.`);
    expect(describeMoves(moves.slice(1), columnName)).toContain('“Ticket 1” moved');
  });
});
