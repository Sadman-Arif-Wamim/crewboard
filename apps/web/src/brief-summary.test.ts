import { describe, expect, it } from 'vitest';
import type { Brief, Ticket } from './api.ts';
import { briefSummary, durationWords, summaryWords } from './brief-summary.ts';

const brief: Brief = {
  status: 'approved',
  id: 'brief-1',
  project_id: 'project-1',
  title: 'A greeting',
  text: 'Greet people.',
  submitted_by: 'user-1',
  submitted_at: '2026-12-19T09:00:00.000Z',
  proposal_id: 'proposal-1',
  decided_by: 'user-1',
  decided_at: '2026-12-19T10:00:00.000Z',
  ticket_ids: ['api', 'page'],
  tickets: [
    { id: 'api', key: 'DEMO-1' },
    { id: 'page', key: 'DEMO-2' },
  ],
};

function done(id: string, lane: Ticket['lane'], doneAt: string): Ticket {
  return {
    status: 'done',
    id,
    key: id === 'api' ? 'DEMO-1' : 'DEMO-2',
    project_id: 'project-1',
    title: id,
    description: '',
    lane,
    created_at: '2026-12-19T10:00:00.000Z',
    acceptance_criteria: [],
    labels: [],
    revision: 1,
    blocker_ids: [],
    approved_by: 'user-1',
    done_at: doneAt,
  };
}

const api = done('api', 'backend', '2026-12-19T11:00:00.000Z');
const page = done('page', 'frontend', '2026-12-19T12:05:00.000Z');

describe('briefSummary', () => {
  it('sums up a brief whose tickets are all done, up to the last one', () => {
    const summary = briefSummary(brief, [page, api]);
    expect(summary).toEqual({
      count: 2,
      lanes: [
        { lane: 'backend', count: 1 },
        { lane: 'frontend', count: 1 },
      ],
      tookMs: 125 * 60_000,
    });
    expect(summary && summaryWords(summary)).toBe(
      'All 2 tickets are done (1 backend, 1 frontend), 2 h 5 min after approval.',
    );
  });

  it('says nothing while a ticket is open or unknown', () => {
    const ready: Ticket = { ...api, status: 'ready', ready_at: api.created_at };
    expect(briefSummary(brief, [ready, page])).toBeUndefined();
    expect(briefSummary(brief, [api])).toBeUndefined();
    expect(briefSummary({ ...brief, ticket_ids: [] }, [api])).toBeUndefined();
  });
});

describe('durationWords', () => {
  it('uses the two largest units', () => {
    expect(durationWords(59_000)).toBe('under a minute');
    expect(durationWords(60 * 60_000)).toBe('1 h');
    expect(durationWords(26 * 60 * 60_000)).toBe('1 d 2 h');
  });
});
