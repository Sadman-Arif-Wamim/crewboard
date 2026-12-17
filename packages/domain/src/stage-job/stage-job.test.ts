import { OrgId, ProjectId, RunId, RunnerId, StageJobId, TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { parseCommitId } from '../project/repository.ts';
import { parseFencingToken, parseLeaseDuration, type FencingToken } from '../lease/lease.ts';
import type { StageJobResult } from './run-result.ts';
import {
  checkStageJobWrite,
  claimStageJob,
  completeStageJob,
  isClaimable,
  releaseStageJob,
  renewStageJobLease,
  type LeasedStageJob,
  type QueuedStageJob,
} from './stage-job.ts';

const startEpochMs = 1_800_000_000_000;

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const baseCommit = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));

const durationMs = parsed(parseLeaseDuration(30_000));

const succeededRun: StageJobResult = {
  outcome: 'succeeded',
  change: { commit: baseCommit, diff: { filesChanged: 1, insertions: 3, deletions: 0 } },
  test: { status: 'not_configured' },
};
const failedRun: StageJobResult = {
  outcome: 'failed',
  reason: 'empty_change',
  message: 'The agent changed no file.',
  change: null,
  test: null,
};
const token = (value: number): FencingToken => parsed(parseFencingToken(value));

function aSetup() {
  const clock = createManualClock({ startEpochMs });
  const ids = createSeededIdGenerator(clock, createSeededRandom(11));
  const alice = RunnerId.generate(ids);
  const bob = RunnerId.generate(ids);
  return { clock, ids, deps: { clock, ids }, alice, bob };
}

/** A queued job; a retry's job starts from a token above its previous attempt's. */
function aQueuedJob(
  ids: ReturnType<typeof aSetup>['ids'],
  startingToken: FencingToken = token(0),
): QueuedStageJob {
  return {
    id: StageJobId.generate(ids),
    orgId: OrgId.generate(ids),
    projectId: ProjectId.generate(ids),
    ticketId: TicketId.generate(ids),
    runId: RunId.generate(ids),
    stage: 'build',
    attempt: 1,
    baseCommit,
    queuedAtEpochMs: startEpochMs,
    status: 'queued',
    lease: { status: 'available', fencingToken: startingToken },
  };
}

function claimed(setup: ReturnType<typeof aSetup>, job = aQueuedJob(setup.ids)): LeasedStageJob {
  return parsed(claimStageJob(job, setup.deps, { runner: setup.alice, durationMs })).job;
}

describe('claimStageJob', () => {
  it('grants the next token above the one the job started from, and records the claim', () => {
    const setup = aSetup();
    const job = aQueuedJob(setup.ids, token(7));
    const claim = parsed(claimStageJob(job, setup.deps, { runner: setup.alice, durationMs }));
    expect(claim.job).toMatchObject({
      status: 'leased',
      lease: {
        status: 'held',
        holder: setup.alice,
        fencingToken: 8,
        expiresAtEpochMs: startEpochMs + 30_000,
      },
    });
    expect(claim.event).toEqual({
      type: 'StageJobClaimed',
      version: 1,
      occurredAtEpochMs: startEpochMs,
      payload: {
        orgId: job.orgId,
        projectId: job.projectId,
        ticketId: job.ticketId,
        runId: job.runId,
        jobId: job.id,
        stage: 'build',
        attempt: 1,
        runnerId: setup.alice,
        fencingToken: 8,
      },
    });
  });

  it('refuses a job another runner holds, until its lease runs out', () => {
    const setup = aSetup();
    const job = claimed(setup);
    expect(isClaimable(job, setup.clock)).toBe(false);
    expect(claimStageJob(job, setup.deps, { runner: setup.bob, durationMs })).toEqual({
      ok: false,
      error: {
        code: 'StageJobNotClaimable',
        message: 'The stage job is finished, or another runner’s lease on it has not run out.',
      },
    });
    setup.clock.advanceMs(29_999);
    expect(isClaimable(job, setup.clock)).toBe(false);
    setup.clock.advanceMs(1);
    expect(isClaimable(job, setup.clock)).toBe(true);
    expect(
      parsed(claimStageJob(job, setup.deps, { runner: setup.bob, durationMs })).job.lease,
    ).toMatchObject({ holder: setup.bob, fencingToken: 2 });
  });

  it('refuses a finished job', () => {
    const setup = aSetup();
    const leased = claimed(setup);
    const done = parsed(
      completeStageJob(leased, setup.clock, {
        holder: setup.alice,
        fencingToken: token(1),
        result: succeededRun,
      }),
    ).job;
    expect(isClaimable(done, setup.clock)).toBe(false);
    expect(claimStageJob(done, setup.deps, { runner: setup.bob, durationMs })).toMatchObject({
      ok: false,
      error: { code: 'StageJobNotClaimable' },
    });
  });

  it('counts a queued job as claimable', () => {
    const setup = aSetup();
    expect(isClaimable(aQueuedJob(setup.ids), setup.clock)).toBe(true);
  });
});

describe('the fenced writes', () => {
  it('refuses an unknown job', () => {
    const setup = aSetup();
    const claim = { holder: setup.alice, fencingToken: token(1) };
    expect(checkStageJobWrite(undefined, setup.clock, claim)).toEqual({
      ok: false,
      error: {
        code: 'StageJobNotFound',
        message: 'The organization has no stage job with this ID.',
      },
    });
    expect(renewStageJobLease(undefined, setup.clock, { ...claim, durationMs })).toMatchObject({
      ok: false,
      error: { code: 'StageJobNotFound' },
    });
  });

  it('refuses a stale token, another runner, and a job nobody holds', () => {
    const setup = aSetup();
    const first = claimed(setup);
    setup.clock.advanceMs(30_000);
    const second = parsed(claimStageJob(first, setup.deps, { runner: setup.alice, durationMs }));
    const stale = { holder: setup.alice, fencingToken: token(1) };
    for (const result of [
      renewStageJobLease(second.job, setup.clock, { ...stale, durationMs }),
      releaseStageJob(second.job, setup.clock, { ...stale, reason: 'shutdown' }),
      completeStageJob(second.job, setup.clock, { ...stale, result: failedRun }),
      checkStageJobWrite(second.job, setup.clock, { holder: setup.bob, fencingToken: token(2) }),
      checkStageJobWrite(aQueuedJob(setup.ids), setup.clock, stale),
    ]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    }
  });

  it('refuses the current holder once its lease has run out', () => {
    const setup = aSetup();
    const job = claimed(setup);
    setup.clock.advanceMs(30_000);
    expect(
      completeStageJob(job, setup.clock, {
        holder: setup.alice,
        fencingToken: token(1),
        result: succeededRun,
      }),
    ).toMatchObject({ ok: false, error: { code: 'LeaseExpired' } });
  });

  it('renews the lease from now, recording nothing', () => {
    const setup = aSetup();
    const job = claimed(setup);
    setup.clock.advanceMs(10_000);
    const renewed = parsed(
      renewStageJobLease(job, setup.clock, {
        holder: setup.alice,
        fencingToken: token(1),
        durationMs,
      }),
    );
    expect(renewed).toEqual({
      ...job,
      lease: { ...job.lease, expiresAtEpochMs: startEpochMs + 40_000 },
    });
  });

  it('releases the job to the queue with its token and the reason', () => {
    const setup = aSetup();
    const job = claimed(setup);
    setup.clock.advanceMs(5_000);
    const released = parsed(
      releaseStageJob(job, setup.clock, {
        holder: setup.alice,
        fencingToken: token(1),
        reason: 'runner_error',
      }),
    );
    expect(released.job).toMatchObject({
      status: 'queued',
      lease: { status: 'available', fencingToken: 1 },
    });
    expect(released.job).not.toHaveProperty('completedBy');
    expect(released.event).toMatchObject({
      type: 'StageJobReleased',
      version: 1,
      occurredAtEpochMs: startEpochMs + 5_000,
      payload: { jobId: job.id, runnerId: setup.alice, fencingToken: 1, reason: 'runner_error' },
    });
    // The next claim takes a higher token, so the released holder's token is stale for good.
    expect(
      parsed(claimStageJob(released.job, setup.deps, { runner: setup.bob, durationMs })).job.lease
        .fencingToken,
    ).toBe(2);
  });

  it('completes the job with the run’s result and its outcome, keeping its token', () => {
    const setup = aSetup();
    const job = claimed(setup);
    setup.clock.advanceMs(20_000);
    const completed = parsed(
      completeStageJob(job, setup.clock, {
        holder: setup.alice,
        fencingToken: token(1),
        result: failedRun,
      }),
    );
    expect(completed.job).toMatchObject({
      status: 'completed',
      lease: { status: 'available', fencingToken: 1 },
      outcome: 'failed',
      result: failedRun,
      completedBy: setup.alice,
      completedAtEpochMs: startEpochMs + 20_000,
    });
    expect(completed.event).toMatchObject({
      type: 'StageJobCompleted',
      occurredAtEpochMs: startEpochMs + 20_000,
      payload: { jobId: job.id, runnerId: setup.alice, fencingToken: 1, outcome: 'failed' },
    });
    expect(
      completeStageJob(completed.job, setup.clock, {
        holder: setup.alice,
        fencingToken: token(1),
        result: failedRun,
      }),
    ).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
  });
});
