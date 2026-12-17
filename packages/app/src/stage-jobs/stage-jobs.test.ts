import {
  parseCommitId,
  parseFencingToken,
  parseLeaseDuration,
  type FencingToken,
  type QueuedStageJob,
} from '@crewboard/domain';
import { OrgId, ProjectId, RunId, RunnerId, StageJobId, TicketId } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import {
  checkRepositoryFetch,
  claimNextJob,
  completeJob,
  releaseJob,
  renewJobLease,
  unknownJob,
  withFencedJob,
} from './stage-jobs.ts';
import { createInMemoryStageJobs } from './test-support.ts';

const startEpochMs = 1_800_000_000_000;
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const baseCommit = parsed(parseCommitId('c0ffee'.padEnd(40, '0')));

const token = (value: number): FencingToken => parsed(parseFencingToken(value));

function aSetup() {
  const clock = createManualClock({ startEpochMs });
  const ids = createSeededIdGenerator(clock, createSeededRandom(23));
  const jobs = createInMemoryStageJobs();
  const tracer = createRecordingTracer();
  const orgId = OrgId.generate(ids);
  const alice = RunnerId.generate(ids);
  const bob = RunnerId.generate(ids);
  const deps = {
    clock,
    ids,
    tracer,
    store: jobs.storeFor(orgId),
    leaseDurationMs: parsed(parseLeaseDuration(30_000)),
  };
  /** A queued job of the organization, queued `ageMs` before now. */
  const aJob = (ageMs = 0, startingToken = 0, of: OrgId = orgId): QueuedStageJob => {
    const job: QueuedStageJob = {
      id: StageJobId.generate(ids),
      orgId: of,
      projectId: ProjectId.generate(ids),
      ticketId: TicketId.generate(ids),
      runId: RunId.generate(ids),
      stage: 'build',
      attempt: 1,
      baseCommit,
      queuedAtEpochMs: startEpochMs - ageMs,
      status: 'queued',
      lease: { status: 'available', fencingToken: token(startingToken) },
    };
    jobs.add(job);
    return job;
  };
  return { clock, ids, jobs, tracer, orgId, alice, bob, deps, aJob };
}

type Setup = ReturnType<typeof aSetup>;

async function claimedBy(setup: Setup, runnerId: RunnerId) {
  const claim = await claimNextJob(setup.deps, { runnerId, traceId });
  if (claim.kind !== 'claimed') {
    throw new Error('Expected a job to claim.');
  }
  return claim;
}

describe('claimNextJob', () => {
  it('finds nothing to claim in an organization without queued jobs', async () => {
    const setup = aSetup();
    setup.aJob(0, 0, OrgId.generate(setup.ids));
    expect(await claimNextJob(setup.deps, { runnerId: setup.alice, traceId })).toEqual({
      kind: 'none',
    });
    expect(setup.jobs.events).toEqual([]);
  });

  it('claims the oldest job, above the token it started from, and records the claim', async () => {
    const setup = aSetup();
    setup.aJob(1_000);
    const oldest = setup.aJob(5_000, 4);
    const claim = await claimedBy(setup, setup.alice);
    expect(claim.job).toMatchObject({
      id: oldest.id,
      status: 'leased',
      lease: { holder: setup.alice, fencingToken: 5, expiresAtEpochMs: startEpochMs + 30_000 },
    });
    expect(claim.eventSeq).toBe(1);
    expect(setup.jobs.job(oldest.id)).toEqual(claim.job);
    expect(setup.jobs.events).toEqual(['StageJobClaimed']);
    expect(setup.tracer.spans.map((span) => span.name)).toEqual(['app.claimNextJob']);
  });

  it('claims a job again once its lease has run out, by the app’s clock', async () => {
    const setup = aSetup();
    setup.aJob();
    await claimedBy(setup, setup.alice);
    expect(await claimNextJob(setup.deps, { runnerId: setup.bob, traceId })).toEqual({
      kind: 'none',
    });
    setup.clock.advanceMs(30_000);
    const again = await claimedBy(setup, setup.bob);
    expect(again.job.lease).toMatchObject({ holder: setup.bob, fencingToken: 2 });
  });
});

describe('the fenced writes', () => {
  it('renew the lease from now, recording nothing', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    setup.clock.advanceMs(10_000);
    const renewed = await renewJobLease(setup.deps, {
      jobId: job.id,
      claim: { holder: setup.alice, fencingToken: token(1) },
    });
    expect(renewed).toMatchObject({
      ok: true,
      value: { lease: { expiresAtEpochMs: startEpochMs + 40_000 } },
    });
    expect(setup.jobs.job(job.id)).toMatchObject({
      lease: { expiresAtEpochMs: startEpochMs + 40_000 },
    });
    expect(setup.jobs.events).toEqual(['StageJobClaimed']);
    expect(setup.tracer.spans.map((span) => span.name)).toEqual([
      'app.claimNextJob',
      'app.renewJobLease',
    ]);
  });

  it('release the job with its event', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    const released = await releaseJob(setup.deps, {
      jobId: job.id,
      claim: { holder: setup.alice, fencingToken: token(1) },
      reason: 'shutdown',
      traceId,
    });
    expect(released).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(setup.jobs.job(job.id)).toMatchObject({ status: 'queued', lease: { fencingToken: 1 } });
    expect(setup.jobs.events).toEqual(['StageJobClaimed', 'StageJobReleased']);
    expect(setup.tracer.spans.map((span) => span.name)).toEqual([
      'app.claimNextJob',
      'app.releaseJob',
    ]);
  });

  it('complete the job with its outcome and event', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    const completed = await completeJob(setup.deps, {
      jobId: job.id,
      claim: { holder: setup.alice, fencingToken: token(1) },
      outcome: 'failed',
      traceId,
    });
    expect(completed).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(setup.jobs.job(job.id)).toMatchObject({
      status: 'completed',
      outcome: 'failed',
      completedBy: setup.alice,
    });
    expect(setup.tracer.spans.map((span) => span.name)).toEqual([
      'app.claimNextJob',
      'app.completeJob',
    ]);
  });

  it('refuse a stale token, an expired lease and an unknown job, changing nothing', async () => {
    const setup = aSetup();
    setup.aJob();
    const first = await claimedBy(setup, setup.alice);
    setup.clock.advanceMs(30_000);
    const second = await claimedBy(setup, setup.bob);
    const before = setup.jobs.job(first.job.id);
    const stale = { jobId: first.job.id, claim: { holder: setup.alice, fencingToken: token(1) } };
    expect(await renewJobLease(setup.deps, stale)).toMatchObject({
      ok: false,
      error: { code: 'StaleLease' },
    });
    expect(
      await releaseJob(setup.deps, { ...stale, reason: 'runner_error', traceId }),
    ).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    expect(
      await completeJob(setup.deps, { ...stale, outcome: 'succeeded', traceId }),
    ).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    setup.clock.advanceMs(30_000);
    expect(
      await completeJob(setup.deps, {
        jobId: second.job.id,
        claim: { holder: setup.bob, fencingToken: token(2) },
        outcome: 'succeeded',
        traceId,
      }),
    ).toMatchObject({ ok: false, error: { code: 'LeaseExpired' } });
    expect(
      await renewJobLease(setup.deps, { ...stale, jobId: StageJobId.generate(setup.ids) }),
    ).toMatchObject({ ok: false, error: { code: 'StageJobNotFound' } });
    expect(setup.jobs.job(first.job.id)).toEqual(before);
    expect(setup.jobs.events).toEqual(['StageJobClaimed', 'StageJobClaimed']);
  });

  it('never run the write when the guard refuses', async () => {
    const setup = aSetup();
    const job = setup.aJob();
    let ran = false;
    const result = await withFencedJob(
      setup.deps,
      { jobId: job.id, claim: { holder: setup.alice, fencingToken: token(0) } },
      () => {
        ran = true;
        return Promise.resolve(unknownJob());
      },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    expect(ran).toBe(false);
  });

  it('answer a job ID that does not parse as not found', () => {
    expect(unknownJob()).toEqual({
      ok: false,
      error: {
        code: 'StageJobNotFound',
        message: 'The organization has no stage job with this ID.',
      },
    });
  });
});

describe('checkRepositoryFetch', () => {
  const signal = createManualCancellation().signal;

  it('answers the job to the runner holding its lease, writing nothing', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    const before = setup.jobs.job(job.id);

    const checked = await checkRepositoryFetch(
      { clock: setup.clock, reader: setup.jobs.reader, tracer: setup.tracer },
      { orgId: setup.orgId, jobId: job.id, claim: { holder: setup.alice, fencingToken: token(1) } },
      signal,
    );

    expect(checked).toEqual({ ok: true, value: job });
    expect(setup.jobs.job(job.id)).toEqual(before);
    expect(setup.jobs.events).toEqual(['StageJobClaimed']);
    expect(setup.tracer.spans.map((span) => span.name)).toEqual([
      'app.claimNextJob',
      'app.checkRepositoryFetch',
    ]);
  });

  it('refuses a stale token, an expired lease, and another organization’s job', async () => {
    const setup = aSetup();
    setup.aJob();
    const first = await claimedBy(setup, setup.alice);
    setup.clock.advanceMs(30_000);
    await claimedBy(setup, setup.bob);
    const deps = { clock: setup.clock, reader: setup.jobs.reader, tracer: setup.tracer };
    const check = (orgId: OrgId, holder: RunnerId, fencingToken: number) =>
      checkRepositoryFetch(
        deps,
        { orgId, jobId: first.job.id, claim: { holder, fencingToken: token(fencingToken) } },
        signal,
      );

    expect(await check(setup.orgId, setup.alice, 1)).toMatchObject({
      ok: false,
      error: { code: 'StaleLease' },
    });
    expect(await check(OrgId.generate(setup.ids), setup.bob, 2)).toMatchObject({
      ok: false,
      error: { code: 'StageJobNotFound' },
    });
    setup.clock.advanceMs(30_000);
    expect(await check(setup.orgId, setup.bob, 2)).toMatchObject({
      ok: false,
      error: { code: 'LeaseExpired' },
    });
  });
});
