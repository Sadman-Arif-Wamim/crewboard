import {
  BriefId,
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { simulatedEngine } from '../engine/engine.ts';
import { parseFencingToken, parseLeaseDuration } from '../lease/lease.ts';
import { parseCommitId } from '../project/repository.ts';
import { claimStageJob, type StageJobSubject } from '../stage-job/stage-job.ts';
import {
  agentTools,
  capabilityFor,
  maxCapabilityLifetimeMs,
  minCapabilityLifetimeMs,
  parseCapabilityLifetime,
  plannerTools,
  ticketTools,
} from './capability.ts';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

function aLeasedJob(
  subjectOf: (ids: ReturnType<typeof createSeededIdGenerator>) => StageJobSubject,
) {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_250 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(13));
  const work = {
    id: StageJobId.generate(ids),
    orgId: OrgId.generate(ids),
    projectId: ProjectId.generate(ids),
    subject: subjectOf(ids),
    runId: RunId.generate(ids),
    stage: 'build',
    role: 'builder' as const,
    attempt: 1,
    baseCommit: parsed(parseCommitId('c0ffee'.padEnd(40, '0'))),
    baseRunId: null,
    queuedAtEpochMs: clock.nowEpochMs(),
  };
  const { job } = parsed(
    claimStageJob(
      {
        ...work,
        status: 'queued',
        lease: { status: 'available', fencingToken: parsed(parseFencingToken(4)) },
      },
      { clock, ids },
      {
        runner: RunnerId.generate(ids),
        engine: simulatedEngine,
        durationMs: parsed(parseLeaseDuration(30_000)),
      },
    ),
  );
  return { clock, work, job };
}

describe('capabilityFor', () => {
  it('names the job, its ticket and its lease’s token, and expires in whole seconds', () => {
    const { clock, work, job } = aLeasedJob((ids) => ({
      kind: 'ticket',
      ticketId: TicketId.generate(ids),
    }));
    expect(
      capabilityFor(job, clock, { lifetimeMs: parsed(parseCapabilityLifetime(60_000)) }),
    ).toEqual({
      orgId: work.orgId,
      projectId: work.projectId,
      subject: work.subject,
      runId: work.runId,
      jobId: work.id,
      fencingToken: 5,
      tools: ticketTools,
      expiresAtEpochMs: 1_800_000_060_000,
    });
  });

  it('gives a planner’s run only propose_plan, and a ticket’s run never', () => {
    const lifetimeMs = parsed(parseCapabilityLifetime(60_000));
    const planner = aLeasedJob((ids) => ({ kind: 'brief', briefId: BriefId.generate(ids) }));
    const ticket = aLeasedJob((ids) => ({ kind: 'ticket', ticketId: TicketId.generate(ids) }));

    expect(capabilityFor(planner.job, planner.clock, { lifetimeMs }).tools).toEqual([
      'propose_plan',
    ]);
    expect(capabilityFor(ticket.job, ticket.clock, { lifetimeMs }).tools).not.toContain(
      'propose_plan',
    );
    expect(agentTools).toEqual([...ticketTools, ...plannerTools]);
  });
});

describe('parseCapabilityLifetime', () => {
  it('takes whole milliseconds from a minute to a day', () => {
    for (const valid of [minCapabilityLifetimeMs, maxCapabilityLifetimeMs]) {
      expect(parseCapabilityLifetime(valid)).toEqual({ ok: true, value: valid });
    }
    for (const invalid of [59_999, 86_400_001, 60_000.5, '60000', undefined]) {
      expect(parseCapabilityLifetime(invalid)).toEqual({
        ok: false,
        error: {
          code: 'InvalidCapabilityLifetime',
          message: 'A capability lasts a whole number of milliseconds from 60000 to 86400000.',
        },
      });
    }
  });
});
