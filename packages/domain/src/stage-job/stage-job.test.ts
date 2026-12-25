import { OrgId, ProjectId, RunId, RunnerId, StageJobId, TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { defaultRoleLimits } from '../agent-profile/role-limits.ts';
import { simulatedEngine } from '../engine/engine.ts';
import { parseCommitId } from '../project/repository.ts';
import { parseFencingToken, parseLeaseDuration, type FencingToken } from '../lease/lease.ts';
import type { StageJobResult } from './run-result.ts';
import {
  abandonStageJob,
  checkStageJobWrite,
  claimStageJob,
  completeStageJob,
  isOverdue,
  queueStageJob,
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
    subject: { kind: 'ticket', ticketId: TicketId.generate(ids) },
    runId: RunId.generate(ids),
    stage: 'build',
    role: 'builder',
    attempt: 1,
    baseCommit,
    baseRunId: null,
    queuedAtEpochMs: startEpochMs,
    status: 'queued',
    lease: { status: 'available', fencingToken: startingToken },
  };
}

function claimed(setup: ReturnType<typeof aSetup>, job = aQueuedJob(setup.ids)): LeasedStageJob {
  return parsed(
    claimStageJob(job, setup.deps, { runner: setup.alice, engine: simulatedEngine, durationMs }),
  ).job;
}

describe('claimStageJob', () => {
  it('grants the next token above the one the job started from, and records the claim', () => {
    const setup = aSetup();
    const job = aQueuedJob(setup.ids, token(7));
    const claim = parsed(
      claimStageJob(job, setup.deps, { runner: setup.alice, engine: simulatedEngine, durationMs }),
    );
    expect(claim.job).toMatchObject({
      status: 'leased',
      engine: 'sim',
      contractVersion: 1,
      lease: {
        status: 'held',
        holder: setup.alice,
        fencingToken: 8,
        expiresAtEpochMs: startEpochMs + 30_000,
      },
    });
    expect(claim.event).toEqual({
      type: 'StageJobClaimed',
      version: 3,
      occurredAtEpochMs: startEpochMs,
      payload: {
        orgId: job.orgId,
        projectId: job.projectId,
        subject: job.subject,
        runId: job.runId,
        jobId: job.id,
        stage: 'build',
        attempt: 1,
        runnerId: setup.alice,
        fencingToken: 8,
        engine: 'sim',
      },
    });
  });

  it('refuses a job that is not queued, even once its lease has run out', () => {
    const setup = aSetup();
    const leased = claimed(setup);
    const done = parsed(
      completeStageJob(leased, setup.clock, {
        holder: setup.alice,
        fencingToken: token(1),
        result: succeededRun,
      }),
    ).job;
    const { job: abandoned } = abandonStageJob(leased, setup.clock, 'superseded');
    setup.clock.advanceMs(30_000);
    for (const job of [leased, done, abandoned]) {
      expect(
        claimStageJob(job, setup.deps, { runner: setup.bob, engine: simulatedEngine, durationMs }),
        job.status,
      ).toEqual({
        ok: false,
        error: {
          code: 'StageJobNotClaimable',
          message: 'The stage job is not waiting for a runner.',
        },
      });
    }
  });
});

describe('queueStageJob', () => {
  function someWork(setup: ReturnType<typeof aSetup>) {
    const { orgId, projectId, subject, runId, stage, role, baseRunId } = aQueuedJob(setup.ids);
    return { orgId, projectId, subject, runId, stage, role, baseCommit, baseRunId };
  }

  it('queues a stage’s first attempt, never leased, and records it', () => {
    const setup = aSetup();
    const work = someWork(setup);
    const { job, event } = queueStageJob(setup.deps, work, undefined);
    expect(job).toEqual({
      ...work,
      id: job.id,
      attempt: 1,
      queuedAtEpochMs: startEpochMs,
      status: 'queued',
      lease: { status: 'available', fencingToken: 0 },
    });
    expect(event).toEqual({
      type: 'StageJobQueued',
      version: 2,
      occurredAtEpochMs: startEpochMs,
      payload: {
        orgId: work.orgId,
        projectId: work.projectId,
        subject: work.subject,
        runId: work.runId,
        jobId: job.id,
        stage: 'build',
        attempt: 1,
      },
    });
  });

  it('queues a retry as a new job, whose first grant is above the last attempt’s', () => {
    const setup = aSetup();
    const { job: ended } = abandonStageJob(
      claimed(setup, aQueuedJob(setup.ids, token(6))),
      setup.clock,
      'lease_expired',
    );
    const { job: retry } = queueStageJob(setup.deps, someWork(setup), ended);
    expect(retry.id).not.toBe(ended.id);
    expect(retry.attempt).toBe(2);
    const claim = parsed(
      claimStageJob(retry, setup.deps, { runner: setup.bob, engine: simulatedEngine, durationMs }),
    );
    expect([ended.lease.fencingToken, claim.job.lease.fencingToken]).toEqual([7, 8]);
  });
});

describe('isOverdue', () => {
  it('is true only of a leased job whose lease has run out', () => {
    const setup = aSetup();
    const job = claimed(setup);
    setup.clock.advanceMs(29_999);
    expect(isOverdue(job, setup.clock)).toBe(false);
    setup.clock.advanceMs(1);
    expect(isOverdue(job, setup.clock)).toBe(true);
    expect(isOverdue(aQueuedJob(setup.ids), setup.clock)).toBe(false);
    expect(isOverdue(abandonStageJob(job, setup.clock, 'lease_expired').job, setup.clock)).toBe(
      false,
    );
  });
});

describe('abandonStageJob', () => {
  it('ends the job with its last token and the reason, and refuses its runner from then on', () => {
    const setup = aSetup();
    const leased = claimed(setup, aQueuedJob(setup.ids, token(2)));
    setup.clock.advanceMs(5_000);
    const { job, event } = abandonStageJob(leased, setup.clock, 'superseded');
    expect(job).toEqual({
      ...leased,
      status: 'abandoned',
      lease: { status: 'available', fencingToken: 3 },
      reason: 'superseded',
      abandonedAtEpochMs: startEpochMs + 5_000,
    });
    expect(event).toEqual({
      type: 'StageJobAbandoned',
      version: 2,
      occurredAtEpochMs: startEpochMs + 5_000,
      payload: {
        orgId: leased.orgId,
        projectId: leased.projectId,
        subject: leased.subject,
        runId: leased.runId,
        jobId: leased.id,
        stage: 'build',
        attempt: 1,
        fencingToken: 3,
        reason: 'superseded',
      },
    });
    const claim = { holder: setup.alice, fencingToken: token(3) };
    expect(checkStageJobWrite(job, setup.clock, claim)).toMatchObject({
      ok: false,
      error: { code: 'StaleLease' },
    });
  });
});

describe('the engine of a job', () => {
  it('stays with a job that ends, and is null for one no runner claimed', () => {
    const setup = aSetup();
    const leased = claimed(setup);
    const claim = { holder: setup.alice, fencingToken: token(1) };
    expect(
      parsed(completeStageJob(leased, setup.clock, { ...claim, result: failedRun })).job.engine,
    ).toBe('sim');
    expect(abandonStageJob(leased, setup.clock, 'lease_expired').job.engine).toBe('sim');
    const queued = aQueuedJob(setup.ids);
    expect(abandonStageJob(queued, setup.clock, 'superseded').job.engine).toBeNull();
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
    const stale = { holder: setup.alice, fencingToken: token(1) };
    const released = releaseStageJob(claimed(setup), setup.clock, { ...stale, reason: 'shutdown' });
    const second = parsed(
      claimStageJob(parsed(released).job, setup.deps, {
        runner: setup.alice,
        engine: simulatedEngine,
        durationMs,
      }),
    );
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

  it('never renews past the time the server takes the job back, however often it is asked', () => {
    const setup = aSetup();
    const claim = { holder: setup.alice, fencingToken: token(1) };
    let job = parsed(
      claimStageJob(aQueuedJob(setup.ids), setup.deps, {
        ...{ runner: setup.alice, engine: simulatedEngine, durationMs },
        limits: { ...defaultRoleLimits.builder, timeMinutes: 1 },
        besideTurnMs: 15_000,
      }),
    ).job;
    for (let renewal = 0; renewal < 5; renewal += 1) {
      setup.clock.advanceMs(12_500);
      job = parsed(renewStageJobLease(job, setup.clock, { ...claim, durationMs }));
    }
    // One minute for the turn and 15 seconds beside it.
    expect(job.lease.expiresAtEpochMs).toBe(startEpochMs + 75_000);
    setup.clock.advanceMs(12_500);
    expect(renewStageJobLease(job, setup.clock, { ...claim, durationMs })).toMatchObject({
      error: { code: 'LeaseExpired' },
    });
    expect(isOverdue(job, setup.clock)).toBe(true);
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
    expect(released.job).not.toHaveProperty('engine');
    expect(released.event).toMatchObject({
      type: 'StageJobReleased',
      version: 2,
      occurredAtEpochMs: startEpochMs + 5_000,
      payload: { jobId: job.id, runnerId: setup.alice, fencingToken: 1, reason: 'runner_error' },
    });
    // The next claim takes a higher token, so the released holder's token is stale for good.
    expect(
      parsed(
        claimStageJob(released.job, setup.deps, {
          runner: setup.bob,
          engine: simulatedEngine,
          durationMs,
        }),
      ).job.lease.fencingToken,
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
