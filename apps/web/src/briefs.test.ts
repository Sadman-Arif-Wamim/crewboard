import { describe, expect, it } from 'vitest';
import type { Brief, PlanProposal } from './api.ts';
import {
  briefStatusWords,
  checkBrief,
  checkReason,
  confirmedPlanWords,
  maxBriefTextLength,
  maxBriefTitleLength,
  madeTickets,
  maxReasonLength,
  planDecisionToSend,
  planLanes,
  planRefusalMessage,
  refusalOfSubmit,
  waitsForTitles,
} from './briefs.ts';

const base = {
  id: 'brief-1',
  project_id: 'project-1',
  title: 'A greeting',
  text: 'Greet people by name.',
  submitted_by: 'user-1',
  submitted_at: '2026-12-19T10:00:00.000Z',
};
const decided = {
  proposal_id: 'proposal-1',
  decided_by: 'user-1',
  decided_at: '2026-12-19T11:00:00.000Z',
};

const proposal: PlanProposal = {
  id: 'proposal-1',
  number: 1,
  run_id: 'run-1',
  proposed_at: '2026-12-19T10:30:00.000Z',
  tickets: [
    { key: 'docs', title: 'Document it', description: '', lane: 'docs', blocked_by: ['api'] },
    { key: 'api', title: 'Add the API', description: '', lane: 'backend', blocked_by: [] },
    {
      key: 'page',
      title: '<img src=x onerror=alert(1)>',
      description: '',
      lane: 'frontend',
      blocked_by: ['api'],
    },
    { key: 'db', title: 'Store names', description: '', lane: 'backend', blocked_by: [] },
  ],
};

describe('planLanes', () => {
  it('groups the plan by lane, in the board’s lane order, keeping the plan’s order in each', () => {
    expect(
      planLanes(proposal).map(({ lane, tickets }) => [lane, tickets.map((ticket) => ticket.key)]),
    ).toEqual([
      ['backend', ['api', 'db']],
      ['frontend', ['page']],
      ['docs', ['docs']],
    ]);
  });
});

describe('waitsForTitles', () => {
  it('names the tickets a ticket waits for by their titles, as written', () => {
    expect(proposal.tickets.map((ticket) => waitsForTitles(ticket, proposal))).toEqual([
      ['Add the API'],
      [],
      ['Add the API'],
      [],
    ]);
  });
});

describe('planDecisionToSend', () => {
  let keys = 0;
  const newKey = () => {
    keys += 1;
    return `example-key-${String(keys)}`;
  };

  it('keeps the key when the same choice is sent again, so a retry never decides twice', () => {
    const first = planDecisionToSend(undefined, { kind: 'approve', proposalId: 'p1' }, newKey);
    expect(planDecisionToSend(first, { kind: 'approve', proposalId: 'p1' }, newKey)).toBe(first);
    const reject = planDecisionToSend(
      undefined,
      { kind: 'reject', proposalId: 'p1', reason: 'Too big.' },
      newKey,
    );
    expect(
      planDecisionToSend(reject, { kind: 'reject', proposalId: 'p1', reason: 'Too big.' }, newKey),
    ).toBe(reject);
  });

  it('gives another proposal, another choice or another reason a new key', () => {
    const first = planDecisionToSend(undefined, { kind: 'approve', proposalId: 'p1' }, newKey);
    const keysOf = [
      planDecisionToSend(first, { kind: 'approve', proposalId: 'p2' }, newKey),
      planDecisionToSend(first, { kind: 'reject', proposalId: 'p1', reason: 'No.' }, newKey),
    ].map((sent) => sent.key);
    expect(new Set([first.key, ...keysOf]).size).toBe(3);
    const reject = planDecisionToSend(
      undefined,
      { kind: 'reject', proposalId: 'p1', reason: 'No.' },
      newKey,
    );
    expect(
      planDecisionToSend(reject, { kind: 'reject', proposalId: 'p1', reason: 'Not yet.' }, newKey)
        .key,
    ).not.toBe(reject.key);
  });
});

describe('checkBrief', () => {
  it('accepts a title and text, counting code points as the server does', () => {
    expect(checkBrief({ title: '🙂'.repeat(maxBriefTitleLength), text: 'Build it.' })).toEqual({});
  });

  it('names each field that cannot be sent', () => {
    expect(checkBrief({ title: '  ', text: '' })).toEqual({
      title: 'Give the brief a title.',
      text: 'Say what you want built.',
    });
    expect(
      checkBrief({
        title: 'x'.repeat(maxBriefTitleLength + 1),
        text: 'x'.repeat(maxBriefTextLength + 1),
      }),
    ).toEqual({
      title: 'Keep the title to 200 characters.',
      text: 'Keep the brief to 20000 characters.',
    });
  });
});

describe('refusalOfSubmit', () => {
  it('puts a field’s problem on that field, and the rest on the form', () => {
    expect(
      refusalOfSubmit({
        kind: 'refused',
        status: 422,
        code: 'InvalidBriefText',
        detail: 'Too long.',
      }),
    ).toEqual({
      field: 'text',
      message: 'Too long.',
    });
    expect(refusalOfSubmit({ kind: 'refused', status: 422, code: 'InvalidName' })).toMatchObject({
      field: 'title',
    });
    expect(refusalOfSubmit({ kind: 'refused', status: 409, code: 'RepositoryNotReady' })).toEqual({
      message: 'The project’s repository is not ready. Submit the brief once it is.',
    });
    expect(refusalOfSubmit({ kind: 'refused', status: 422 })).toEqual({
      message: 'The brief wasn’t submitted. Try again.',
    });
  });
});

describe('madeTickets', () => {
  const planned = (key: string) => ({
    ...{ key, title: key, description: '', lane: 'backend' as const, blocked_by: [] },
  });
  const proposal = {
    ...{ id: 'proposal-1', number: 1, run_id: 'run-1', proposed_at: '2026-12-19T09:30:00.000Z' },
    tickets: [planned('api'), planned('page')],
  };
  const [api, page] = [
    { id: 'ticket-a', key: 'DEMO-4' },
    { id: 'ticket-b', key: 'DEMO-5' },
  ];
  const approved: Brief = {
    ...{ status: 'approved', ...base, ...decided },
    ...{ ticket_ids: ['ticket-a', 'ticket-b'], tickets: [api, page] },
  };

  it('gives the ticket made from each of the plan’s, which the approval lists in its order', () => {
    expect([...madeTickets(approved, proposal)]).toEqual([
      ['api', api],
      ['page', page],
    ]);
  });

  it('gives none before the approval, or for another proposal', () => {
    expect(madeTickets({ status: 'planning', ...base }, proposal).size).toBe(0);
    expect(madeTickets(approved, { ...proposal, id: 'proposal-2' }).size).toBe(0);
  });
});

describe('checkReason', () => {
  it('asks for a reason of 1 to 4,000 characters', () => {
    expect(checkReason(' ')).toBe('Say why, so the next brief can do better.');
    expect(checkReason('x'.repeat(maxReasonLength + 1))).toBe('Keep it to 4000 characters.');
    expect(checkReason('Split the page from the API.')).toBeUndefined();
  });
});

describe('confirmedPlanWords and briefStatusWords', () => {
  const briefs: Brief[] = [
    { status: 'planning', ...base },
    { status: 'proposed', ...base, latest_proposal_id: 'proposal-1' },
    { status: 'approved', ...base, ...decided, ticket_ids: [], tickets: [] },
    { status: 'rejected', ...base, ...decided, reason: 'Too big.' },
    { status: 'planning_failed', ...base, failed_at: '2026-12-19T12:00:00.000Z' },
  ];

  it('confirms only what the server recorded', () => {
    expect(briefs.map(confirmedPlanWords)).toEqual([
      undefined,
      undefined,
      'Approved',
      'Rejected',
      undefined,
    ]);
  });

  it('names each state', () => {
    expect(briefs.map(briefStatusWords)).toEqual([
      'Planning',
      'Plan ready',
      'Approved',
      'Rejected',
      'Planning failed',
    ]);
  });
});

describe('planRefusalMessage', () => {
  it.each([
    [
      'ProposalSuperseded',
      'The planner proposed a new plan since you looked. Read the new plan before deciding.',
    ],
    ['BriefDecided', 'This brief was already decided, or has no plan to decide on.'],
    ['PlanProposalNotFound', 'This brief or its plan no longer exists.'],
    [undefined, 'The decision wasn’t recorded. Try again.'],
  ])('explains %s', (code, message) => {
    expect(
      planRefusalMessage({ kind: 'refused', status: 409, ...(code === undefined ? {} : { code }) }),
    ).toBe(message);
  });

  it('shows the server’s words for a reason it refused', () => {
    expect(
      planRefusalMessage({
        kind: 'refused',
        status: 422,
        code: 'InvalidPlanRejectionReason',
        detail: 'A reason is 1 to 4000 characters.',
      }),
    ).toBe('A reason is 1 to 4000 characters.');
  });
});
