import { describe, expect, it } from 'vitest';
import type { Ticket, TicketEvent } from './api.ts';
import {
  actorName,
  blockersOf,
  dependentsOf,
  eventWords,
  formatWhen,
  ticketHistoryQuery,
  ticketQuery,
  runsOf,
  milestonesOf,
} from './ticket-detail.ts';

const createdAt = '2027-01-15T08:00:00.000Z';
const me = 'user-me';

function aTicket(id: string, blockerIds: string[] = [], title = `Ticket ${id}`): Ticket {
  return {
    status: 'draft',
    id,
    key: `DEMO-${id}`,
    project_id: 'project-1',
    title,
    description: '',
    lane: 'backend',
    created_at: createdAt,
    acceptance_criteria: [],
    labels: [],
    revision: 1,
    blocker_ids: blockerIds,
  };
}

function anEvent(type: string, payload: Record<string, unknown> = {}): TicketEvent {
  return {
    id: 'event-1',
    org_id: 'org-1',
    seq: 7,
    type,
    version: 1,
    occurred_at: createdAt,
    actor: { kind: 'user', user_id: me },
    trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    payload: { ticket_id: 'a', ...payload },
  };
}

describe('the query keys', () => {
  it('name the organization, the project and the ticket', () => {
    const api = {} as never;
    expect(ticketQuery(api, 'org-1', 'project-1', 'a').queryKey).toEqual([
      'ticket',
      'org-1',
      'project-1',
      'a',
    ]);
    const history = ticketHistoryQuery(api, 'org-1', 'project-1', 'a');
    expect(history.queryKey).toEqual(['ticket-history', 'org-1', 'project-1', 'a']);
    expect(history.initialPageParam).toBeUndefined();
  });

  it('read the next, older page from the previous page’s cursor, and stop without one', () => {
    const { getNextPageParam } = ticketHistoryQuery({} as never, 'org-1', 'project-1', 'a');
    const next = (nextCursor: string | undefined) =>
      getNextPageParam({ events: [], nextCursor }, [], undefined, [undefined]);
    expect(next('older')).toBe('older');
    expect(next(undefined)).toBeUndefined();
  });
});

describe('blockersOf', () => {
  it('lists what the ticket waits for, with each ticket the board has', () => {
    const blocker = aTicket('b');
    const waiting = aTicket('a', ['b', 'gone']);
    expect(blockersOf(waiting, [waiting, blocker])).toEqual([
      { id: 'b', ticket: blocker },
      { id: 'gone', ticket: undefined },
    ]);
  });

  it('lists nothing for a ticket that waits for none', () => {
    expect(blockersOf(aTicket('a'), [aTicket('b')])).toEqual([]);
  });
});

describe('dependentsOf', () => {
  it('lists the tickets that wait for it, and no others', () => {
    const first = aTicket('b', ['a']);
    const second = aTicket('c', ['x', 'a']);
    expect(dependentsOf('a', [aTicket('a'), first, aTicket('d', ['x']), second])).toEqual([
      first,
      second,
    ]);
  });
});

describe('actorName', () => {
  const nameOf = (id: string) => (id === me ? 'You' : 'Ben Example');

  it('names people, a part of crewboard, a runner and an agent', () => {
    expect(actorName({ kind: 'user', user_id: me }, nameOf)).toBe('You');
    expect(actorName({ kind: 'user', user_id: 'user-other' }, nameOf)).toBe('Ben Example');
    expect(actorName({ kind: 'system', component: 'scheduler' }, nameOf)).toBe('scheduler');
    expect(actorName({ kind: 'runner', runner_id: 'runner-1' }, nameOf)).toBe('A runner');
    expect(actorName({ kind: 'agent', run_id: 'run-1' }, nameOf)).toBe('An agent');
  });
});

describe('eventWords for an event of a newer release', () => {
  it('says only that something happened, whatever its type', () => {
    const event = { ...anEvent('ticket.of_a_newer_release'), is_known: false as const };
    expect(eventWords(event, () => undefined)).toBe(
      'Something happened that this version can’t show',
    );
  });
});

describe('eventWords', () => {
  const named: Record<string, { key: string; title: string }> = {
    b: { key: 'DEMO-3', title: 'Log each request' },
  };
  const ticketOf = (id: string) => named[id];

  it.each([
    ['ticket.created', {}, 'Created'],
    ['ticket.blocker_added', { blocker_id: 'b' }, 'Now waits for DEMO-3 “Log each request”'],
    [
      'ticket.blocker_removed',
      { blocker_id: 'b' },
      'No longer waits for DEMO-3 “Log each request”',
    ],
    ['ticket.blocker_added', { blocker_id: 'gone' }, 'Now waits for a ticket not on this board'],
    ['ticket.blocker_removed', {}, 'No longer waits for a ticket'],
    ['stage_job.claimed', { stage: 'build' }, 'Picked up for the build stage'],
    ['stage_job.released', { stage: 'build' }, 'Put back in the queue for the build stage'],
    ['stage_job.completed', { stage: 'build', outcome: 'succeeded' }, 'Finished the build stage'],
    ['stage_job.completed', { stage: 'build', outcome: 'failed' }, 'Failed the build stage'],
    ['stage_job.claimed', {}, 'Picked up for a stage'],
    [
      'stage_job.claimed',
      { stage: 'build', engine: 'alt-sim' },
      'Picked up for the build stage with the alt-sim engine',
    ],
    ['stage_job.claimed', { stage: 'qa', engine: null }, 'Picked up for the qa stage'],
    [
      'tool_call.decided',
      { tool: 'get_ticket', decision: 'allowed' },
      'Called the get_ticket tool',
    ],
    [
      'tool_call.decided',
      { tool: 'post_progress', decision: 'refused' },
      'Was refused the post_progress tool',
    ],
    ['tool_call.decided', {}, 'Was refused a tool'],
    ['artifact.attached', {}, 'Attached a document'],
    ['review.requested', {}, 'Asked for a review'],
    ['ticket.review_opened', {}, 'Waiting for a person to review the change'],
    ['ticket.review_decided', { decision: 'approved' }, 'Approved the change'],
    ['ticket.review_decided', { decision: 'changes_requested' }, 'Asked for changes'],
    ['ticket.review_closed', {}, 'Review closed without a decision'],
    ['ticket.marked_ready', {}, 'Ready to start'],
    ['ticket.started', {}, 'Started'],
    ['ticket.submitted_for_qa', {}, 'Sent to QA'],
    ['ticket.passed_qa', {}, 'Passed QA'],
    ['ticket.failed_qa', {}, 'Sent back by QA'],
    ['ticket.submitted_for_review', {}, 'Sent for review'],
    ['ticket.work_resumed', {}, 'Back to work'],
    ['ticket.approved', {}, 'Approved'],
    ['ticket.done', {}, 'Done'],
    ['ticket.merged', {}, 'Merged into main'],
    ['ticket.merge_conflicted', {}, 'Sent back to build: the change conflicts with main'],
    ['ticket.changes_requested', {}, 'Changes asked for in review'],
    ['ticket.blocked', { from: 'InQa' }, 'Blocked'],
    ['ticket.unblocked', {}, 'Unblocked'],
    ['stage_job.queued', { stage: 'build' }, 'Waiting for a runner for the build stage'],
    [
      'stage_job.abandoned',
      { stage: 'build', reason: 'lease_expired' },
      'Lost the runner for the build stage',
    ],
    [
      'stage_job.abandoned',
      { stage: 'build', reason: 'superseded' },
      'Stopped waiting for the build stage',
    ],
    ['example.unknown', {}, 'example.unknown'],
  ])('says %s with %o as “%s”', (type, payload, words) => {
    expect(eventWords(anEvent(type, payload), ticketOf)).toBe(words);
  });
});

describe('formatWhen', () => {
  it('gives the date and time in the time zone asked for', () => {
    expect(formatWhen(createdAt, { locale: 'en-GB', timeZone: 'UTC' })).toBe('15 Jan 2027, 08:00');
    expect(formatWhen(createdAt, { locale: 'en-GB', timeZone: 'Asia/Tokyo' })).toBe(
      '15 Jan 2027, 17:00',
    );
  });
});

describe('runsOf', () => {
  const event = (type: string, payload: Record<string, unknown>) =>
    ({ type, payload }) as unknown as TicketEvent;

  it('lists each run queued in the history once, with its stage', () => {
    expect(
      runsOf([
        event('stage_job.queued', { run_id: 'run-qa', stage: 'qa' }),
        event('stage_job.completed', { run_id: 'run-build', stage: 'build' }),
        event('stage_job.queued', { run_id: 'run-build', stage: 'build' }),
        event('ticket.created', {}),
      ]),
    ).toEqual([
      { id: 'run-qa', stage: 'qa' },
      { id: 'run-build', stage: 'build' },
    ]);
  });
});

describe('milestonesOf', () => {
  const base = {
    id: 'ticket-1',
    key: 'DEMO-1',
    project_id: 'project-1',
    title: 'A ticket',
    description: '',
    lane: 'backend' as const,
    created_at: '2026-12-19T09:00:00.000Z',
    acceptance_criteria: [],
    labels: [],
    revision: 1,
    blocker_ids: [],
  };
  const at = '2026-12-19T10:00:00.000Z';

  it('gives the creation, then when the state was reached', () => {
    expect(milestonesOf({ ...base, status: 'draft' })).toEqual([
      { label: 'Created', at: base.created_at },
    ]);
    expect(milestonesOf({ ...base, status: 'blocked', reason: 'Why.', blocked_at: at })).toEqual([
      { label: 'Created', at: base.created_at },
      { label: 'Blocked since', at },
    ]);
  });
});
