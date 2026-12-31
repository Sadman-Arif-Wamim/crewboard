import { describe, expect, it } from 'vitest';
import type { Ticket } from './api.ts';
import { eventWords, startsOnceWords } from './ticket-detail.ts';

const createdAt = '2027-01-15T08:00:00.000Z';

function aTicket(id: string, blockerIds: string[] = []): Ticket {
  return {
    ...{ status: 'draft', id, key: `DEMO-${id}`, project_id: 'project-1', title: `Ticket ${id}` },
    ...{ description: '', lane: 'backend', created_at: createdAt, blocker_ids: blockerIds },
    ...{ acceptance_criteria: [], labels: [], revision: 1 },
  };
}

function anEdit(fields: unknown) {
  return {
    ...{ id: 'event-1', org_id: 'org-1', seq: 7, type: 'ticket.edited', version: 1 },
    ...{ occurred_at: createdAt, trace_id: '4bf92f3577b34da6a3ce929d0e0e4736' },
    actor: { kind: 'user' as const, user_id: 'user-me' },
    payload: { ticket_id: 'a', fields },
  };
}

describe('eventWords for an edit', () => {
  const words = (fields: unknown) => eventWords(anEdit(fields), () => undefined);

  it('names the fields that changed', () => {
    expect(words(['labels'])).toBe('Edited the labels');
    expect(words(['title', 'lane', 'acceptance_criteria'])).toBe(
      'Edited the title, lane and acceptance criteria',
    );
  });

  it('says so without names it cannot read', () => {
    expect(words(undefined)).toBe('Edited');
  });
});

describe('startsOnceWords', () => {
  it('names the tickets that are not done, and counts those the board lacks', () => {
    const [a, b] = [aTicket('a'), aTicket('b')];
    const done = { ...aTicket('c'), ...{ status: 'done', approved_by: 'u', done_at: createdAt } };
    const board = [a, b, done as Ticket];
    const once = (...ids: string[]) => startsOnceWords(aTicket('x', ids), board);
    expect(once()).toBeUndefined();
    expect(once('c')).toBeUndefined();
    expect(once('a', 'c')).toBe(`${a.key} is done`);
    expect(once('a', 'b')).toBe(`${a.key} and ${b.key} are done`);
    expect(once('a', 'elsewhere')).toBe(`${a.key} and a ticket not on this board are done`);
    expect(once('elsewhere', 'gone')).toBe('2 tickets not on this board are done');
  });
});
