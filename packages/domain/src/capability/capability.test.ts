import { OrgId, ProjectId, RunId, RunnerId, StageJobId, TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { parseFencingToken, parseLeaseDuration } from '../lease/lease.ts';
import { parseCommitId } from '../project/repository.ts';
import { claimStageJob } from '../stage-job/stage-job.ts';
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

describe('capabilityFor', () => {
  it('names the job, its ticket and its lease’s token, and expires in whole seconds', () => {
    const clock = createManualClock({ startEpochMs: 1_800_000_000_250 });
    const ids = createSeededIdGenerator(clock, createSeededRandom(13));
    const work = {
      id: StageJobId.generate(ids),
      orgId: OrgId.generate(ids),
      projectId: ProjectId.generate(ids),
      ticketId: TicketId.generate(ids),
      runId: RunId.generate(ids),
      stage: 'build',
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
        { runner: RunnerId.generate(ids), durationMs: parsed(parseLeaseDuration(30_000)) },
      ),
    );
    expect(
      capabilityFor(job, clock, {
        tools: ['get_ticket', 'post_progress'],
        lifetimeMs: parsed(parseCapabilityLifetime(60_000)),
      }),
    ).toEqual({
      orgId: work.orgId,
      projectId: work.projectId,
      ticketId: work.ticketId,
      runId: work.runId,
      jobId: work.id,
      fencingToken: 5,
      tools: ['get_ticket', 'post_progress'],
      expiresAtEpochMs: 1_800_000_060_000,
    });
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
