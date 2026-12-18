import { BriefId, PlanProposalId, ProjectId, RunId, StageJobId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { emptyGraph, findCycle, graphFromEdges } from '../graph/graph.ts';
import { approvePlan, proposePlan, submitBrief } from './brief.ts';
import { parsePlanDraft, type PlanDraft } from './plan-draft.ts';

/** A small pool of keys, so random edges often meet and close cycles. */
const keys = ['a', 'b', 'c', 'd', 'e', 'f'];

/** Any set of drafts over the pool, with arbitrary edges: some plans hold cycles, most do not. */
const aRawPlan = fc
  .subarray(keys, { minLength: 1 })
  .chain((chosen) =>
    fc.tuple(
      fc.constant(chosen),
      fc.array(fc.subarray(chosen, { maxLength: Math.min(3, chosen.length) }), {
        minLength: chosen.length,
        maxLength: chosen.length,
      }),
    ),
  )
  .map(([chosen, blockers]) => ({
    tickets: chosen.map((key, index) => ({
      key,
      title: `Ticket ${key}`,
      lane: 'backend',
      blocked_by: (blockers[index] ?? []).filter((blocker) => blocker !== key),
    })),
  }));

function approve(plan: PlanDraft) {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(3));
  const deps = { clock, ids };
  const submitted = submitBrief(deps, {
    id: BriefId.generate(ids),
    projectId: ProjectId.generate(ids),
    submittedBy: UserId.generate(ids),
    title: 'A brief',
    text: 'Build it.',
  });
  if (!submitted.ok) {
    throw new Error('The brief does not parse.');
  }
  const proposed = proposePlan(deps, submitted.value.brief, {
    id: PlanProposalId.generate(ids),
    number: 1,
    jobId: StageJobId.generate(ids),
    runId: RunId.generate(ids),
    plan,
  });
  if (!proposed.ok) {
    throw new Error('The plan is not proposed.');
  }
  const { brief, proposal } = proposed.value;
  return approvePlan(deps, brief, proposal, {
    approvedBy: UserId.generate(ids),
    graph: emptyGraph(),
  });
}

describe('plans', () => {
  it('an accepted plan always produces an acyclic graph with every edge it named', () => {
    fc.assert(
      fc.property(aRawPlan, (raw) => {
        const parsed = parsePlanDraft(raw);
        fc.pre(parsed.ok);
        const approval = approve(parsed.value);
        if (!approval.ok) {
          throw new Error('An accepted plan was not approved.');
        }
        const { graph, ticketIds } = approval.value;
        expect(findCycle(graph)).toBeUndefined();
        expect(graphFromEdges(graph).ok).toBe(true);
        const edgeCount = [...graph.values()].reduce((sum, blockers) => sum + blockers.size, 0);
        expect(edgeCount).toBe(raw.tickets.reduce((sum, t) => sum + t.blocked_by.length, 0));
        expect(ticketIds.size).toBe(raw.tickets.length);
      }),
    );
  });

  it('a plan is refused exactly when its edges hold a cycle', () => {
    fc.assert(
      fc.property(aRawPlan, (raw) => {
        const edges = new Map(
          raw.tickets.map((ticket) => [ticket.key, new Set(ticket.blocked_by)] as const),
        );
        // findCycle is typed on ticket IDs; any strings serve for this check.
        const hasCycle = findCycle(edges as never) !== undefined;
        const parsed = parsePlanDraft(raw);
        expect(parsed.ok).toBe(!hasCycle);
        if (!parsed.ok) {
          expect(parsed.error.problems.every(({ code }) => code === 'cycle')).toBe(true);
        }
      }),
    );
  });
});
