import { describe, expect, it } from 'vitest';
import type { Ticket } from './api.ts';
import {
  boardColumns,
  cardAt,
  firstCard,
  nextCard,
  positionOf,
  runLabel,
  ticketsQueryKey,
  type BoardColumn,
} from './board.ts';

const createdAt = '2027-01-15T08:00:00.000Z';
let count = 0;

/** A ticket in the given state with that state's fields. IDs are numbered in creation order. */
function aTicket(
  status: Ticket['status'],
  overrides: {
    id?: string;
    title?: string;
    blocker_ids?: string[];
    run_id?: string;
    waiting?: { engines: string[] | null };
    reason?: string;
  } = {},
): Ticket {
  count += 1;
  const base = {
    id: overrides.id ?? `ticket-${String(count)}`,
    key: `DEMO-${String(count)}`,
    project_id: 'project-1',
    title: overrides.title ?? `Ticket ${String(count)}`,
    description: '',
    lane: 'backend' as const,
    created_at: createdAt,
    acceptance_criteria: [],
    labels: [],
    revision: 1,
    blocker_ids: overrides.blocker_ids ?? [],
  };
  const runId = overrides.run_id ?? '0193a000-0000-7000-8000-00000000abcd';
  const { waiting = null, reason = 'Waiting for a decision' } = overrides;
  switch (status) {
    case 'draft':
      return { status, ...base };
    case 'ready':
      return { status, ...base, ready_at: createdAt };
    case 'in_progress':
      return { status, ...base, run_id: runId, started_at: createdAt, waiting };
    case 'in_qa':
      return { status, ...base, run_id: runId, qa_started_at: createdAt, waiting };
    case 'in_review':
      return { status, ...base, review_requested_at: createdAt };
    case 'done':
      return { status, ...base, approved_by: 'user-1', done_at: createdAt };
    case 'blocked':
      return { status, ...base, reason, blocked_at: createdAt };
  }
}

/** Columns holding the given number of cards each, in board order. */
function columnsOf(...counts: number[]): readonly BoardColumn[] {
  return counts.map((cards, column) => ({
    status: 'draft',
    name: `Column ${String(column)}`,
    tone: 'muted',
    cards: Array.from({ length: cards }, (_, card) => ({
      id: `card-${String(column)}-${String(card)}`,
      key: `DEMO-${String(card + 1)}`,
      title: 'A card',
      lane: 'backend',
      labels: [],
      openBlockers: 0,
      run: undefined,
      waiting: undefined,
      blockedBecause: undefined,
      needsYou: false,
    })),
  }));
}

describe('ticketsQueryKey', () => {
  it('is per organization and project', () => {
    expect(ticketsQueryKey('org-1', 'project-1')).toEqual(['tickets', 'org-1', 'project-1']);
  });
});

describe('boardColumns', () => {
  it('says on a card what its run waits for, and why it is blocked', () => {
    const cards = boardColumns([
      aTicket('in_progress'),
      aTicket('in_progress', { waiting: { engines: null } }),
      aTicket('in_qa', { waiting: { engines: ['alt-sim'] } }),
      aTicket('blocked', { reason: `The build stage failed.\n${'Example. '.repeat(40)}` }),
    ]).flatMap((column) => column.cards);
    expect(cards.map((card) => card.waiting)).toEqual([
      undefined,
      'Waiting for a runner',
      'Waiting for a runner with: alt-sim',
      undefined,
    ]);
    const reason = cards.at(-1)?.blockedBecause ?? '';
    expect(reason).toMatch(/^The build stage failed\. Example\. .*…$/);
    expect(reason.length).toBeLessThanOrEqual(120);
    expect(cards[0]?.blockedBecause).toBeUndefined();
  });

  it('has one column per state, in the domain’s order, even with no tickets', () => {
    expect(
      boardColumns([]).map(({ status, name, tone, cards }) => [status, name, tone, cards]),
    ).toEqual([
      ['draft', 'Draft', 'muted', []],
      ['ready', 'Ready', 'info', []],
      ['in_progress', 'In progress', 'acc', []],
      ['in_qa', 'In QA', 'acc', []],
      ['in_review', 'In review', 'warn', []],
      ['done', 'Done', 'ok', []],
      ['blocked', 'Blocked', 'bad', []],
    ]);
  });

  it('puts each ticket in its state’s column, keeping their order', () => {
    const first = aTicket('ready', { title: 'First' });
    const done = aTicket('done', { title: 'Shipped' });
    const second = aTicket('ready', { title: 'Second' });
    const columns = boardColumns([first, done, second]);
    const titles = Object.fromEntries(
      columns.map((column) => [column.status, column.cards.map((card) => card.title)]),
    );
    expect(titles).toEqual({
      draft: [],
      ready: ['First', 'Second'],
      in_progress: [],
      in_qa: [],
      in_review: [],
      done: ['Shipped'],
      blocked: [],
    });
  });

  it('gives each card its ticket’s id, key, title, lane and labels', () => {
    const ticket = { ...aTicket('draft', { id: 'ticket-a', title: 'Add a health endpoint' }) };
    const [draft] = boardColumns([{ ...ticket, lane: 'docs', labels: ['bug'] }]);
    expect(draft?.cards).toEqual([
      {
        id: 'ticket-a',
        key: ticket.key,
        title: 'Add a health endpoint',
        lane: 'docs',
        labels: ['bug'],
        openBlockers: 0,
        run: undefined,
        needsYou: false,
      },
    ]);
  });

  it('marks only the tickets that wait for a person’s review as needing you', () => {
    const states = ['draft', 'ready', 'in_review', 'done', 'blocked'] as const;
    const columns = boardColumns(states.map((status) => aTicket(status, { id: status })));
    const needing = columns.flatMap((column) =>
      column.cards.filter((card) => card.needsYou).map((card) => card.id),
    );
    expect(needing).toEqual(['in_review']);
  });

  it('leaves out what the filter hides, and still counts it as a blocker', () => {
    const hidden = aTicket('ready', { id: 'hidden' });
    const shown = aTicket('draft', { id: 'shown', blocker_ids: ['hidden'] });
    const columns = boardColumns([hidden, shown], (ticket) => ticket.id === 'shown');
    expect(columns.flatMap((column) => column.cards)).toMatchObject([
      { id: 'shown', openBlockers: 1 },
    ]);
  });

  it('counts only the blockers that are not done yet', () => {
    const done = aTicket('done', { id: 'done-blocker' });
    const ready = aTicket('ready', { id: 'ready-blocker' });
    const blocked = aTicket('blocked', { id: 'blocked-blocker' });
    const waiting = aTicket('draft', {
      id: 'waiting',
      blocker_ids: ['done-blocker', 'ready-blocker', 'blocked-blocker'],
    });
    const columns = boardColumns([done, ready, blocked, waiting]);
    const at = positionOf(columns, 'waiting');
    expect(at && cardAt(columns, at)?.openBlockers).toBe(2);
  });

  it('counts a blocker it does not know as open', () => {
    const columns = boardColumns([aTicket('draft', { id: 'waiting', blocker_ids: ['elsewhere'] })]);
    expect(columns[0]?.cards[0]?.openBlockers).toBe(1);
  });

  it('counts none when every blocker is done', () => {
    const columns = boardColumns([
      aTicket('done', { id: 'blocker' }),
      aTicket('draft', { id: 'waiting', blocker_ids: ['blocker'] }),
    ]);
    expect(columns[0]?.cards[0]?.openBlockers).toBe(0);
  });

  it('names the run of a ticket in progress', () => {
    const columns = boardColumns([
      aTicket('in_progress', { run_id: '0193a000-0000-7000-8000-0000feedbeef' }),
    ]);
    expect(columns[2]?.cards[0]?.run).toBe('Build run · feedbeef');
  });
});

describe('runLabel', () => {
  it('names a build run and a QA run by the last 8 characters of their IDs', () => {
    const runId = '0193a5b2-7c1e-7d40-9a3b-5e6f7a8b9c0d';
    expect(runLabel(aTicket('in_progress', { run_id: runId }))).toBe('Build run · 7a8b9c0d');
    expect(runLabel(aTicket('in_qa', { run_id: runId }))).toBe('QA run · 7a8b9c0d');
  });

  it('tells apart two runs started in the same millisecond', () => {
    // UUIDv7: the first 48 bits are the millisecond, so both IDs start the same way.
    const sameMillisecond = [
      '0193a5b2-7c1e-7d40-9a3b-5e6f7a8b9c0d',
      '0193a5b2-7c1e-7a11-8f02-1c2d3e4f5061',
    ];
    const labels = sameMillisecond.map((run_id) => runLabel(aTicket('in_progress', { run_id })));
    expect(new Set(labels).size).toBe(2);
  });

  it('names no run for a ticket that has none', () => {
    const withoutRun = ['draft', 'ready', 'in_review', 'done', 'blocked'] as const;
    expect(withoutRun.map((status) => runLabel(aTicket(status)))).toEqual(
      withoutRun.map(() => undefined),
    );
  });
});

describe('firstCard', () => {
  it('is the top card of the first column that has any', () => {
    expect(firstCard(columnsOf(0, 0, 2, 1))).toEqual({ column: 2, card: 0 });
  });

  it('is undefined on a board with no cards', () => {
    expect(firstCard(columnsOf(0, 0, 0))).toBeUndefined();
  });
});

describe('positionOf and cardAt', () => {
  it('find a card by its ticket, and the card at a position', () => {
    const columns = columnsOf(1, 0, 3);
    expect(positionOf(columns, 'card-2-1')).toEqual({ column: 2, card: 1 });
    expect(cardAt(columns, { column: 2, card: 1 })?.id).toBe('card-2-1');
  });

  it('find nothing for a ticket or a position the board does not have', () => {
    const columns = columnsOf(1);
    expect(positionOf(columns, 'gone')).toBeUndefined();
    expect(cardAt(columns, { column: 0, card: 1 })).toBeUndefined();
    expect(cardAt(columns, { column: 3, card: 0 })).toBeUndefined();
  });
});

describe('nextCard', () => {
  const columns = columnsOf(3, 0, 2, 0, 4);

  it.each([
    ['ArrowDown', { column: 0, card: 0 }, { column: 0, card: 1 }],
    ['ArrowUp', { column: 0, card: 2 }, { column: 0, card: 1 }],
    ['Home', { column: 4, card: 3 }, { column: 4, card: 0 }],
    ['End', { column: 4, card: 1 }, { column: 4, card: 3 }],
    // Skips the empty column between them.
    ['ArrowRight', { column: 0, card: 1 }, { column: 2, card: 1 }],
    ['ArrowLeft', { column: 4, card: 1 }, { column: 2, card: 1 }],
    // Lands on the last card of a shorter column.
    ['ArrowRight', { column: 0, card: 2 }, { column: 2, card: 1 }],
    ['ArrowLeft', { column: 2, card: 1 }, { column: 0, card: 1 }],
    // Keeps the row in a longer column.
    ['ArrowRight', { column: 2, card: 1 }, { column: 4, card: 1 }],
  ])('moves with %s from %o to %o', (key, from, to) => {
    expect(nextCard(columns, from, key)).toEqual(to);
  });

  it.each([
    ['ArrowDown', { column: 0, card: 2 }],
    ['ArrowUp', { column: 0, card: 0 }],
    ['Home', { column: 0, card: 0 }],
    ['End', { column: 0, card: 2 }],
    ['ArrowLeft', { column: 0, card: 1 }],
    ['ArrowRight', { column: 4, card: 1 }],
    ['Enter', { column: 0, card: 1 }],
    ['a', { column: 2, card: 0 }],
  ])('moves nothing with %s from %o', (key, from) => {
    expect(nextCard(columns, from, key)).toBeUndefined();
  });

  it('moves nothing up or down in a column with one card', () => {
    const single = columnsOf(1);
    expect(nextCard(single, { column: 0, card: 0 }, 'ArrowDown')).toBeUndefined();
    expect(nextCard(single, { column: 0, card: 0 }, 'End')).toBeUndefined();
  });
});
