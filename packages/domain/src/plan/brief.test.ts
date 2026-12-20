import {
  BriefId,
  PlanProposalId,
  ProjectId,
  RunId,
  StageJobId,
  TicketId,
  UserId,
  type Result,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { emptyGraph, findCycle, graphFromEdges } from '../graph/graph.ts';
import { TicketStatus } from '../ticket/ticket.ts';
import {
  approvePlan,
  failPlanning,
  maxBriefTextLength,
  maxPlanRejectionReasonLength,
  parseBriefText,
  parseBriefTitle,
  parsePlanRejectionReason,
  proposePlan,
  rejectPlan,
  submitBrief,
  type Brief,
  type PlanningBrief,
  type PlanProposal,
  type ProposedBrief,
} from './brief.ts';
import { parsePlanDraft, type PlanDraft } from './plan-draft.ts';

function value<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value: ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

function setup() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(5));
  return { clock, ids, deps: { clock, ids } };
}

const person = value(UserId.parse('01936d8a-0000-7000-8000-000000000002'));

function aPlan(): PlanDraft {
  return value(
    parsePlanDraft({
      tickets: [
        { key: 'schema', title: 'Add the schema', lane: 'backend' },
        { key: 'api', title: 'Serve the API', lane: 'backend', blocked_by: ['schema'] },
        { key: 'page', title: 'Show the page', lane: 'frontend', blocked_by: ['api', 'schema'] },
      ],
    }),
  );
}

function aBrief(s: ReturnType<typeof setup>): PlanningBrief {
  return value(
    submitBrief(s.deps, {
      id: BriefId.generate(s.ids),
      projectId: ProjectId.generate(s.ids),
      submittedBy: person,
      title: 'A notes page',
      text: 'People keep notes on a page of their own.',
    }),
  ).brief;
}

function propose(s: ReturnType<typeof setup>, brief: Brief, number = 1) {
  return value(
    proposePlan(s.deps, brief, {
      id: PlanProposalId.generate(s.ids),
      number,
      jobId: StageJobId.generate(s.ids),
      runId: RunId.generate(s.ids),
      plan: aPlan(),
    }),
  );
}

function aProposedBrief(s: ReturnType<typeof setup>): {
  brief: ProposedBrief;
  proposal: PlanProposal;
} {
  return propose(s, aBrief(s));
}

describe('parsing', () => {
  it('trims a brief and makes its line endings \\n', () => {
    expect(parseBriefText('  First line\r\nSecond line  ')).toEqual({
      ok: true,
      value: 'First line\nSecond line',
    });
  });

  it.each([
    ['empty', ' '],
    ['too long', 'x'.repeat(maxBriefTextLength + 1)],
    ['holding NUL', 'a\u0000b'],
  ])('refuses a brief that is %s', (_name, text) => {
    expect(parseBriefText(text)).toMatchObject({ ok: false, error: { code: 'InvalidBriefText' } });
  });

  it('accepts the longest brief', () => {
    expect(parseBriefText('x'.repeat(maxBriefTextLength)).ok).toBe(true);
  });

  it('parses a title by the rules of names', () => {
    expect(parseBriefTitle('')).toMatchObject({
      ok: false,
      error: { code: 'InvalidName', field: 'briefTitle' },
    });
  });

  it.each([
    ['empty', ''],
    ['too long', 'x'.repeat(maxPlanRejectionReasonLength + 1)],
  ])('refuses a rejection reason that is %s', (_name, reason) => {
    expect(parsePlanRejectionReason(reason)).toMatchObject({
      ok: false,
      error: { code: 'InvalidPlanRejectionReason' },
    });
  });
});

describe('submitBrief', () => {
  it('records the brief, with IDs only in its event', () => {
    const s = setup();
    const brief = aBrief(s);
    const submitted = value(
      submitBrief(s.deps, {
        id: brief.id,
        projectId: brief.projectId,
        submittedBy: person,
        title: ' A notes page ',
        text: 'Notes',
      }),
    );

    expect(submitted.brief).toMatchObject({ status: 'planning', title: 'A notes page' });
    expect(submitted.event).toEqual({
      type: 'BriefSubmitted',
      version: 1,
      occurredAtEpochMs: 1_800_000_000_000,
      payload: { projectId: brief.projectId, briefId: brief.id, submittedBy: person },
    });
  });

  it('refuses an invalid brief', () => {
    const s = setup();
    const refused = submitBrief(s.deps, {
      id: BriefId.generate(s.ids),
      projectId: ProjectId.generate(s.ids),
      submittedBy: person,
      title: 'A title',
      text: '',
    });

    expect(refused).toMatchObject({ ok: false, error: { code: 'InvalidBriefText' } });
  });
});

describe('proposePlan', () => {
  it('makes each new proposal the latest', () => {
    const s = setup();
    const first = aProposedBrief(s);
    const second = propose(s, first.brief, 2);

    expect(second.brief.latestProposalId).toBe(second.proposal.id);
    expect(second.proposal).toMatchObject({ briefId: first.brief.id, number: 2 });
    expect(second.event.payload).toEqual({
      projectId: first.brief.projectId,
      briefId: first.brief.id,
      proposalId: second.proposal.id,
      jobId: second.proposal.jobId,
      runId: second.proposal.runId,
    });
  });

  it('is refused once the brief is decided', () => {
    const s = setup();
    const { brief, proposal } = aProposedBrief(s);
    const rejected = value(
      rejectPlan(s.deps, brief, proposal, {
        rejectedBy: person,
        reason: value(parsePlanRejectionReason('Too big')),
      }),
    );
    const again = proposePlan(s.deps, rejected.brief, {
      id: PlanProposalId.generate(s.ids),
      number: 2,
      jobId: StageJobId.generate(s.ids),
      runId: RunId.generate(s.ids),
      plan: aPlan(),
    });

    expect(again).toMatchObject({ ok: false, error: { code: 'BriefDecided' } });
  });
});

describe('approvePlan', () => {
  it('creates every ticket and edge, then makes each ticket Ready', () => {
    const s = setup();
    const { brief, proposal } = aProposedBrief(s);
    const approval = value(
      approvePlan(s.deps, brief, proposal, { approvedBy: person, graph: emptyGraph() }),
    );
    const id = (key: string) => approval.ticketIds.get(key as never);

    expect(approval.brief).toMatchObject({
      status: 'approved',
      proposalId: proposal.id,
      ticketIds: approval.tickets.map((ticket) => ticket.id),
    });
    expect(approval.tickets.map((ticket) => [ticket.title, ticket.status])).toEqual([
      ['Add the schema', TicketStatus.Ready],
      ['Serve the API', TicketStatus.Ready],
      ['Show the page', TicketStatus.Ready],
    ]);
    expect(approval.graph).toEqual(
      new Map([
        [id('api'), new Set([id('schema')])],
        [id('page'), new Set([id('api'), id('schema')])],
      ]),
    );
    expect(approval.ticketEvents.map((event) => event.type)).toEqual([
      ...['TicketCreated', 'TicketCreated', 'TicketCreated'],
      ...['BlockerAdded', 'BlockerAdded', 'BlockerAdded'],
      ...['TicketMarkedReady', 'TicketMarkedReady', 'TicketMarkedReady'],
    ]);
    expect(approval.approved.payload).toEqual({
      projectId: brief.projectId,
      briefId: brief.id,
      proposalId: proposal.id,
      approvedBy: person,
      ticketIds: approval.tickets.map((ticket) => ticket.id),
    });
  });

  it('adds the plan to the edges a project has already', () => {
    const s = setup();
    const { brief, proposal } = aProposedBrief(s);
    const [older, oldest] = [TicketId.generate(s.ids), TicketId.generate(s.ids)];
    const graph = value(graphFromEdges(new Map([[older, new Set([oldest])]])));
    const approval = value(approvePlan(s.deps, brief, proposal, { approvedBy: person, graph }));

    expect(approval.graph.get(older)).toEqual(new Set([oldest]));
    expect(findCycle(approval.graph)).toBeUndefined();
  });

  it('refuses a proposal the planner has since replaced', () => {
    const s = setup();
    const first = aProposedBrief(s);
    const second = propose(s, first.brief, 2);
    const refused = approvePlan(s.deps, second.brief, first.proposal, {
      approvedBy: person,
      graph: emptyGraph(),
    });

    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: 'ProposalSuperseded',
        message:
          'The planner proposed again after proposal 1. Look at the latest plan before deciding.',
      },
    });
  });

  it('refuses a second decision', () => {
    const s = setup();
    const { brief, proposal } = aProposedBrief(s);
    const approved = value(
      approvePlan(s.deps, brief, proposal, { approvedBy: person, graph: emptyGraph() }),
    );

    expect(
      approvePlan(s.deps, approved.brief, proposal, { approvedBy: person, graph: emptyGraph() }),
    ).toMatchObject({ ok: false, error: { code: 'BriefDecided' } });
  });

  it('throws for a proposal of another brief', () => {
    const s = setup();
    const { brief } = aProposedBrief(s);
    const other = aProposedBrief(s);

    expect(() =>
      approvePlan(s.deps, brief, other.proposal, { approvedBy: person, graph: emptyGraph() }),
    ).toThrow('A decision on a brief names a proposal of another brief.');
  });
});

describe('rejectPlan', () => {
  it('keeps the reason on the brief and out of the event', () => {
    const s = setup();
    const { brief, proposal } = aProposedBrief(s);
    const reason = value(parsePlanRejectionReason('Split the API ticket in two.'));
    const rejected = value(rejectPlan(s.deps, brief, proposal, { rejectedBy: person, reason }));

    expect(rejected.brief).toMatchObject({ status: 'rejected', reason, decidedBy: person });
    expect(JSON.stringify(rejected.event)).not.toContain('Split');
    expect(rejected.event.payload).toEqual({
      projectId: brief.projectId,
      briefId: brief.id,
      proposalId: proposal.id,
      rejectedBy: person,
    });
  });

  it('refuses a proposal the planner has since replaced', () => {
    const s = setup();
    const first = aProposedBrief(s);
    const second = propose(s, first.brief, 2);

    expect(
      rejectPlan(s.deps, second.brief, first.proposal, {
        rejectedBy: person,
        reason: value(parsePlanRejectionReason('No')),
      }),
    ).toMatchObject({ ok: false, error: { code: 'ProposalSuperseded' } });
  });
});

describe('failPlanning', () => {
  it('fails a brief still planning', () => {
    const s = setup();
    const failed = failPlanning(s.deps, aBrief(s));

    expect(failed).toMatchObject({
      kind: 'failed',
      brief: { status: 'planning_failed' },
      event: { type: 'BriefPlanningFailed' },
    });
  });

  it('leaves a brief with a proposal unchanged', () => {
    const s = setup();

    expect(failPlanning(s.deps, aProposedBrief(s).brief)).toEqual({ kind: 'unchanged' });
  });

  it('refuses proposals afterwards', () => {
    const s = setup();
    const failed = failPlanning(s.deps, aBrief(s));
    if (failed.kind !== 'failed') {
      throw new Error('Expected the brief to fail.');
    }

    expect(
      proposePlan(s.deps, failed.brief, {
        id: PlanProposalId.generate(s.ids),
        number: 1,
        jobId: StageJobId.generate(s.ids),
        runId: RunId.generate(s.ids),
        plan: aPlan(),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'BriefDecided',
        message: 'Planning this brief failed; nothing about it can change any more.',
      },
    });
  });
});
