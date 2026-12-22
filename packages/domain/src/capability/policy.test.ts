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
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { simulatedEngine } from '../engine/engine.ts';
import { parseFencingToken, parseLeaseDuration } from '../lease/lease.ts';
import { parseCommitId } from '../project/repository.ts';
import {
  claimStageJob,
  releaseStageJob,
  type LeasedStageJob,
  type StageJob,
} from '../stage-job/stage-job.ts';
import {
  agentTools,
  capabilityFor,
  parseCapabilityLifetime,
  type AgentTool,
} from './capability.ts';
import { decideToolCall, type ToolCallResource } from './policy.ts';

const startEpochMs = 1_800_000_000_250;
const lifetimeMs = 60_000;

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

function aSetup(tools: readonly AgentTool[] = ['get_ticket', 'post_progress']) {
  const clock = createManualClock({ startEpochMs });
  const ids = createSeededIdGenerator(clock, createSeededRandom(11));
  const claim = (from: StageJob, durationMs: number): LeasedStageJob =>
    parsed(
      claimStageJob(
        from,
        { clock, ids },
        {
          runner: RunnerId.generate(ids),
          engine: simulatedEngine,
          durationMs: parsed(parseLeaseDuration(durationMs)),
        },
      ),
    ).job;
  const job = claim(
    {
      id: StageJobId.generate(ids),
      orgId: OrgId.generate(ids),
      projectId: ProjectId.generate(ids),
      subject: { kind: 'ticket', ticketId: TicketId.generate(ids) },
      runId: RunId.generate(ids),
      stage: 'build',
      role: 'builder',
      attempt: 1,
      baseCommit: parsed(parseCommitId('c0ffee'.padEnd(40, '0'))),
      baseRunId: null,
      queuedAtEpochMs: startEpochMs,
      status: 'queued',
      lease: { status: 'available', fencingToken: parsed(parseFencingToken(4)) },
    },
    600_000,
  );
  const capability = {
    ...capabilityFor(job, clock, { lifetimeMs: parsed(parseCapabilityLifetime(lifetimeMs)) }),
    tools,
  };
  const own: ToolCallResource = {
    orgId: job.orgId,
    projectId: job.projectId,
    subject: job.subject,
  };
  const decide = (
    tool = 'get_ticket',
    resource: ToolCallResource = own,
    now: StageJob | undefined = job,
  ) => decideToolCall(capability, { tool, resource }, now, clock);
  return { clock, ids, job, capability, own, claim, decide };
}

describe('decideToolCall', () => {
  it('allows a tool of the capability on its own ticket, answering the leased job', () => {
    const { decide, job } = aSetup();
    expect(decide()).toEqual({ ok: true, value: job });
  });

  it('refuses a tool the capability does not list, and a name that is no tool', () => {
    const { decide } = aSetup();
    for (const tool of ['request_review', 'delete_everything', '']) {
      expect(decide(tool)).toEqual({
        ok: false,
        error: {
          code: 'ToolNotAllowed',
          message: 'The run’s capability does not allow this tool.',
        },
      });
    }
  });

  it('refuses another ticket, project or organization', () => {
    const { decide, own, ids } = aSetup();
    for (const other of [
      { subject: { kind: 'ticket', ticketId: TicketId.generate(ids) } } as const,
      { subject: { kind: 'brief', briefId: BriefId.generate(ids) } } as const,
      { projectId: ProjectId.generate(ids) },
      { orgId: OrgId.generate(ids) },
    ]) {
      expect(decide('get_ticket', { ...own, ...other })).toEqual({
        ok: false,
        error: { code: 'WrongTicket', message: 'The run’s capability is for another ticket.' },
      });
    }
  });

  it('expires at its time, not before', () => {
    const { decide, clock, capability } = aSetup();
    clock.advanceMs(capability.expiresAtEpochMs - startEpochMs - 1);
    expect(decide().ok).toBe(true);
    clock.advanceMs(1);
    expect(decide()).toEqual({
      ok: false,
      error: { code: 'CapabilityExpired', message: 'The run’s capability has expired.' },
    });
  });

  it('is stale once the job is leased again, given back, or gone', () => {
    const { decide, own, job, claim, clock, ids } = aSetup();
    const released = parsed(
      releaseStageJob(job, clock, {
        holder: job.lease.holder,
        fencingToken: job.lease.fencingToken,
        reason: 'shutdown',
      }),
    ).job;
    const another = { ...job, id: StageJobId.generate(ids) };
    const stale = {
      ok: false,
      error: {
        code: 'StaleCapability',
        message: 'The lease the run’s capability was made for is no longer the job’s.',
      },
    };
    for (const now of [claim(released, 30_000), released, another]) {
      expect(decide('get_ticket', own, now)).toEqual(stale);
    }
    const { capability } = aSetup();
    expect(
      decideToolCall(capability, { tool: 'get_ticket', resource: own }, undefined, clock),
    ).toEqual(stale);
  });

  it('refuses a lease that ran out, though nobody claimed the job since', () => {
    const { decide, own, job, clock } = aSetup();
    const ending: LeasedStageJob = {
      ...job,
      lease: { ...job.lease, expiresAtEpochMs: startEpochMs + 1_000 },
    };
    clock.advanceMs(999);
    expect(decide('get_ticket', own, ending).ok).toBe(true);
    clock.advanceMs(1);
    expect(decide('get_ticket', own, ending)).toEqual({
      ok: false,
      error: {
        code: 'LeaseExpired',
        message: 'The lease on the stage has run out.',
        expiresAtEpochMs: startEpochMs + 1_000,
      },
    });
  });

  it('allows exactly the listed tools, and only from the lease they were minted for', () => {
    fc.assert(
      fc.property(
        fc.subarray([...agentTools]),
        fc.constantFrom(...agentTools),
        fc.integer({ min: -3, max: 3 }),
        (tools, tool, tokenOffset) => {
          const { decide, own, job } = aSetup(tools);
          const now: LeasedStageJob = {
            ...job,
            lease: {
              ...job.lease,
              fencingToken: parsed(parseFencingToken(job.lease.fencingToken + tokenOffset)),
            },
          };
          expect(decide(tool, own, now).ok).toBe(tools.includes(tool) && tokenOffset === 0);
        },
      ),
    );
  });
});
