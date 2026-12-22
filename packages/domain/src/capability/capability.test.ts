import {
  BriefId,
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
  type IdGenerator,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import {
  agentRoles,
  currentContract,
  releasedContracts,
  type AgentRole,
} from '@crewboard/role-contracts';
import { describe, expect, it } from 'vitest';
import { simulatedEngine } from '../engine/engine.ts';
import { parseFencingToken, parseLeaseDuration } from '../lease/lease.ts';
import { parseCommitId } from '../project/repository.ts';
import { claimStageJob, type StageJobSubject } from '../stage-job/stage-job.ts';
import {
  capabilityFor,
  maxCapabilityLifetimeMs,
  minCapabilityLifetimeMs,
  parseCapabilityLifetime,
} from './capability.ts';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

function subjectFor(role: AgentRole, ids: IdGenerator): StageJobSubject {
  return role === 'planner'
    ? { kind: 'brief', briefId: BriefId.generate(ids) }
    : { kind: 'ticket', ticketId: TicketId.generate(ids) };
}

function aLeasedJob(role: AgentRole) {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_250 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(13));
  const work = {
    id: StageJobId.generate(ids),
    orgId: OrgId.generate(ids),
    projectId: ProjectId.generate(ids),
    subject: subjectFor(role, ids),
    runId: RunId.generate(ids),
    stage: 'build',
    role,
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
    const { clock, work, job } = aLeasedJob('builder');
    expect(
      capabilityFor(job, clock, { lifetimeMs: parsed(parseCapabilityLifetime(60_000)) }),
    ).toEqual({
      orgId: work.orgId,
      projectId: work.projectId,
      subject: work.subject,
      runId: work.runId,
      jobId: work.id,
      fencingToken: 5,
      tools: currentContract('builder').tools,
      expiresAtEpochMs: 1_800_000_060_000,
    });
  });

  it.each(agentRoles)('gives a %s the tools of its contract, and no others', (role) => {
    const { clock, job } = aLeasedJob(role);
    const lifetimeMs = parsed(parseCapabilityLifetime(60_000));
    expect(capabilityFor(job, clock, { lifetimeMs }).tools).toEqual(currentContract(role).tools);
  });

  it('gives a job claimed before versions were recorded the first contract’s tools', () => {
    const { clock, job } = aLeasedJob('qa');
    const lifetimeMs = parsed(parseCapabilityLifetime(60_000));
    expect(capabilityFor({ ...job, contractVersion: null }, clock, { lifetimeMs }).tools).toEqual(
      releasedContracts.qa[0].tools,
    );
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
