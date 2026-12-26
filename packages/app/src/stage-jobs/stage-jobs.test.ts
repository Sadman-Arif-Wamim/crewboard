import {
  defaultRunnerEngines,
  parseCommitId,
  parseFencingToken,
  parseLeaseDuration,
  parseRoleEngines,
  parseRunnerEngines,
  type FencingToken,
  type ProgressEntry,
  type QueuedStageJob,
  type StageJobResult,
} from '@crewboard/domain';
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
  pushRunBranch,
  readJobTicket,
  recordProgress,
  releaseJob,
  renewJobLease,
  unknownJob,
  withFencedJob,
} from './stage-jobs.ts';
import {
  createInMemoryRunBranches,
  createInMemoryStageJobs,
  exampleJobTicket,
} from './test-support.ts';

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

const signal = createManualCancellation().signal;

const emptyChange: StageJobResult = {
  outcome: 'failed',
  reason: 'empty_change',
  message: 'The agent changed no file.',
  change: null,
  test: null,
};

const pushedCommit = parsed(parseCommitId('ba5e'.padEnd(40, '1')));

const succeeded: StageJobResult = {
  outcome: 'succeeded',
  change: { commit: pushedCommit, diff: { filesChanged: 1, insertions: 3, deletions: 0 } },
  test: { status: 'passed', durationMs: 120, outputTail: 'ok\n' },
};

function aSetup() {
  const clock = createManualClock({ startEpochMs });
  const ids = createSeededIdGenerator(clock, createSeededRandom(23));
  const jobs = createInMemoryStageJobs();
  const tracer = createRecordingTracer();
  const orgId = OrgId.generate(ids);
  const alice = RunnerId.generate(ids);
  const bob = RunnerId.generate(ids);
  const branches = createInMemoryRunBranches();
  const deps = {
    clock,
    ids,
    tracer,
    store: jobs.storeFor(orgId),
    leaseDurationMs: parsed(parseLeaseDuration(30_000)),
    branches: branches.branches,
    progress: jobs.progressFor(orgId),
  };
  /** A queued job of the organization, queued `ageMs` before now. */
  const aJob = (ageMs = 0, startingToken = 0, of: OrgId = orgId): QueuedStageJob => {
    const job: QueuedStageJob = {
      id: StageJobId.generate(ids),
      orgId: of,
      projectId: ProjectId.generate(ids),
      subject: { kind: 'ticket', ticketId: TicketId.generate(ids) },
      runId: RunId.generate(ids),
      stage: 'build',
      role: 'builder',
      attempt: 1,
      baseCommit,
      baseRunId: null,
      queuedAtEpochMs: startEpochMs - ageMs,
      status: 'queued',
      lease: { status: 'available', fencingToken: token(startingToken) },
    };
    jobs.add(job);
    return job;
  };
  return { clock, ids, jobs, branches, tracer, orgId, alice, bob, deps, aJob };
}

type Setup = ReturnType<typeof aSetup>;

async function claimedBy(setup: Setup, runnerId: RunnerId) {
  const claim = await claimNextJob(setup.deps, {
    runnerId,
    engines: defaultRunnerEngines,
    traceId,
  });
  if (claim.kind !== 'claimed') {
    throw new Error('Expected a job to claim.');
  }
  return claim;
}

/** The runner gives its job back, and another one claims it, with the next token. */
async function handedOver(setup: Setup, from: RunnerId, to: RunnerId) {
  const { job } = await claimedBy(setup, from);
  const released = await releaseJob(setup.deps, {
    jobId: job.id,
    claim: { holder: from, fencingToken: job.lease.fencingToken },
    reason: 'shutdown',
    traceId,
  });
  expect(released.ok).toBe(true);
  return claimedBy(setup, to);
}

describe('claimNextJob', () => {
  it('finds nothing to claim in an organization without queued jobs', async () => {
    const setup = aSetup();
    setup.aJob(0, 0, OrgId.generate(setup.ids));
    expect(
      await claimNextJob(setup.deps, {
        runnerId: setup.alice,
        engines: defaultRunnerEngines,
        traceId,
      }),
    ).toEqual({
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

  it('abandons every job whose lease has run out, by the app’s clock, and claims the next', async () => {
    const setup = aSetup();
    const lost = [setup.aJob(5_000), setup.aJob(4_000)];
    await claimedBy(setup, setup.alice);
    await claimedBy(setup, setup.alice);
    setup.clock.advanceMs(29_999);
    expect(
      await claimNextJob(setup.deps, {
        runnerId: setup.bob,
        engines: defaultRunnerEngines,
        traceId,
      }),
    ).toEqual({
      kind: 'none',
    });
    setup.clock.advanceMs(1);
    const next = setup.aJob(3_000);
    const claim = await claimedBy(setup, setup.bob);
    expect(claim.job).toMatchObject({ id: next.id, lease: { holder: setup.bob, fencingToken: 1 } });
    for (const { id } of lost) {
      expect(setup.jobs.job(id)).toMatchObject({
        status: 'abandoned',
        reason: 'lease_expired',
        lease: { status: 'available', fencingToken: 1 },
      });
    }
    expect(setup.jobs.events.slice(2)).toEqual([
      'StageJobAbandoned',
      'StageJobAbandoned',
      'StageJobClaimed',
    ]);
  });

  it('abandons an overdue job even with nothing else to claim', async () => {
    const setup = aSetup();
    const job = setup.aJob();
    await claimedBy(setup, setup.alice);
    setup.clock.advanceMs(30_000);
    expect(
      await claimNextJob(setup.deps, {
        runnerId: setup.bob,
        engines: defaultRunnerEngines,
        traceId,
      }),
    ).toEqual({
      kind: 'none',
    });
    expect(setup.jobs.job(job.id)?.status).toBe('abandoned');
  });
});

describe('claiming by role and engine', () => {
  const engines = (...names: string[]) => parsed(parseRunnerEngines(names));
  const builderOn = (setup: Setup, ...builder: string[]) => {
    const roles = { planner: ['sim'], builder, qa: ['sim'] };
    setup.jobs.setProfile(setup.orgId, { revision: 1, engines: parsed(parseRoleEngines(roles)) });
  };
  const claimWith = (setup: Setup, runnerId: RunnerId, ...names: string[]) =>
    claimNextJob(setup.deps, { runnerId, engines: engines(...names), traceId });

  it('gives a job only to a runner with one of its role’s engines', async () => {
    const setup = aSetup();
    builderOn(setup, 'alt-sim');
    const job = setup.aJob();
    expect(await claimWith(setup, setup.alice, 'sim')).toEqual({ kind: 'none' });
    expect(await claimWith(setup, setup.bob, 'sim', 'alt-sim')).toMatchObject({
      kind: 'claimed',
      engine: 'alt-sim',
      job: { id: job.id, engine: 'alt-sim' },
    });
  });

  it('runs a job with the first of the role’s engines the runner has', async () => {
    const setup = aSetup();
    builderOn(setup, 'first', 'second');
    setup.aJob(2_000);
    setup.aJob(1_000);
    expect(await claimWith(setup, setup.alice, 'second')).toMatchObject({ engine: 'second' });
    expect(await claimWith(setup, setup.bob, 'second', 'first')).toMatchObject({ engine: 'first' });
  });

  it('follows an edit of the profile for a job already waiting', async () => {
    const setup = aSetup();
    builderOn(setup, 'alt-sim');
    setup.aJob();
    expect((await claimWith(setup, setup.alice, 'sim')).kind).toBe('none');
    builderOn(setup, 'sim');
    expect((await claimWith(setup, setup.alice, 'sim')).kind).toBe('claimed');
  });

  it('abandons an overdue job whose engine the claiming runner does not have', async () => {
    const setup = aSetup();
    builderOn(setup, 'alt-sim');
    const job = setup.aJob();
    await claimWith(setup, setup.alice, 'alt-sim');
    setup.clock.advanceMs(30_000);
    expect(await claimWith(setup, setup.bob, 'sim')).toEqual({ kind: 'none' });
    expect(setup.jobs.job(job.id)).toMatchObject({ status: 'abandoned', engine: 'alt-sim' });
  });

  it('records what the runner has now, even when it claims nothing', async () => {
    const setup = aSetup();
    await claimWith(setup, setup.alice, 'sim', 'alt-sim');
    const unsaid = { downloadsDependencies: null, problem: null };
    expect(setup.jobs.reportOf(setup.alice)).toEqual({ engines: ['alt-sim', 'sim'], ...unsaid });
    await claimWith(setup, setup.alice);
    expect(setup.jobs.reportOf(setup.alice)).toEqual({ engines: [], ...unsaid });
  });

  it('gives no job to a runner with a problem, and records the problem until it is gone', async () => {
    const setup = aSetup();
    const job = setup.aJob();
    const claim = (problem?: 'sandbox_outdated') =>
      claimNextJob(setup.deps, {
        ...{ runnerId: setup.alice, engines: defaultRunnerEngines, traceId },
        ...(problem === undefined ? {} : { problem }),
        downloadsDependencies: true,
      });
    expect(await claim('sandbox_outdated')).toEqual({ kind: 'none' });
    expect(setup.jobs.job(job.id)?.status).toBe('queued');
    expect(setup.jobs.reportOf(setup.alice)).toEqual({
      ...{ engines: [], downloadsDependencies: true, problem: 'sandbox_outdated' },
    });

    expect((await claim()).kind).toBe('claimed');
    expect(setup.jobs.reportOf(setup.alice)).toMatchObject({ engines: ['sim'], problem: null });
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

  it('complete the job with its result, its outcome and event', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    const completed = await completeJob(
      setup.deps,
      {
        jobId: job.id,
        claim: { holder: setup.alice, fencingToken: token(1) },
        result: emptyChange,
        traceId,
      },
      signal,
    );
    expect(completed).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(setup.jobs.job(job.id)).toMatchObject({
      status: 'completed',
      outcome: 'failed',
      result: emptyChange,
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
    const second = await handedOver(setup, setup.alice, setup.bob);
    const before = setup.jobs.job(second.job.id);
    const stale = { jobId: second.job.id, claim: { holder: setup.alice, fencingToken: token(1) } };
    expect(await renewJobLease(setup.deps, stale)).toMatchObject({
      ok: false,
      error: { code: 'StaleLease' },
    });
    expect(
      await releaseJob(setup.deps, { ...stale, reason: 'runner_error', traceId }),
    ).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    expect(
      await completeJob(setup.deps, { ...stale, result: emptyChange, traceId }, signal),
    ).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    setup.clock.advanceMs(30_000);
    expect(
      await completeJob(
        setup.deps,
        {
          jobId: second.job.id,
          claim: { holder: setup.bob, fencingToken: token(2) },
          result: emptyChange,
          traceId,
        },
        signal,
      ),
    ).toMatchObject({ ok: false, error: { code: 'LeaseExpired' } });
    expect(
      await renewJobLease(setup.deps, { ...stale, jobId: StageJobId.generate(setup.ids) }),
    ).toMatchObject({ ok: false, error: { code: 'StageJobNotFound' } });
    expect(setup.jobs.job(second.job.id)).toEqual(before);
    expect(setup.jobs.events).toEqual(['StageJobClaimed', 'StageJobReleased', 'StageJobClaimed']);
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
    const first = await handedOver(setup, setup.alice, setup.bob);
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

describe('readJobTicket', () => {
  it('answers the ticket to the runner holding the job’s lease, writing nothing', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    const before = setup.jobs.job(job.id);

    const read = await readJobTicket(
      { clock: setup.clock, reader: setup.jobs.reader, tracer: setup.tracer },
      { orgId: setup.orgId, jobId: job.id, claim: { holder: setup.alice, fencingToken: token(1) } },
      signal,
    );

    expect(read).toEqual({ ok: true, value: exampleJobTicket });
    expect(setup.jobs.job(job.id)).toEqual(before);
    expect(setup.tracer.spans.map((span) => span.name)).toEqual([
      'app.claimNextJob',
      'app.readJobTicket',
    ]);
  });

  it('refuses a stale token, an expired lease, and another organization’s job', async () => {
    const setup = aSetup();
    setup.aJob();
    const first = await handedOver(setup, setup.alice, setup.bob);
    const deps = { clock: setup.clock, reader: setup.jobs.reader, tracer: setup.tracer };
    const read = (orgId: OrgId, holder: RunnerId, fencingToken: number) =>
      readJobTicket(
        deps,
        { orgId, jobId: first.job.id, claim: { holder, fencingToken: token(fencingToken) } },
        signal,
      );

    expect(await read(setup.orgId, setup.alice, 1)).toMatchObject({
      ok: false,
      error: { code: 'StaleLease' },
    });
    expect(await read(OrgId.generate(setup.ids), setup.bob, 2)).toMatchObject({
      ok: false,
      error: { code: 'StageJobNotFound' },
    });
    setup.clock.advanceMs(30_000);
    expect(await read(setup.orgId, setup.bob, 2)).toMatchObject({
      ok: false,
      error: { code: 'LeaseExpired' },
    });
  });
});

describe('completing with a commit', () => {
  it('needs the run’s branch to point at the commit', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    const input = {
      jobId: job.id,
      claim: { holder: setup.alice, fencingToken: token(1) },
      result: succeeded,
      traceId,
    };

    expect(await completeJob(setup.deps, input, signal)).toMatchObject({
      ok: false,
      error: { code: 'RunBranchMissing' },
    });
    expect(setup.jobs.job(job.id)).toMatchObject({ status: 'leased' });

    setup.branches.setTip(job.id, pushedCommit);
    expect(await completeJob(setup.deps, input, signal)).toEqual({
      ok: true,
      value: { eventSeq: 2 },
    });
    expect(setup.jobs.job(job.id)).toMatchObject({
      status: 'completed',
      outcome: 'succeeded',
      result: succeeded,
    });
  });
});

describe('a planner’s job', () => {
  const noChange: StageJobResult = {
    outcome: 'succeeded',
    change: null,
    test: { status: 'not_configured' },
  };

  async function aClaimedPlannerJob() {
    const setup = aSetup();
    const queued = setup.aJob();
    setup.jobs.add({
      ...queued,
      subject: { kind: 'brief', briefId: BriefId.generate(setup.ids) },
      stage: 'plan',
      role: 'planner',
    });
    const { job } = await claimedBy(setup, setup.alice);
    const claim = { holder: setup.alice, fencingToken: job.lease.fencingToken };
    return { setup, job, claim };
  }

  it('succeeds only once its run proposed a plan', async () => {
    const { setup, job, claim } = await aClaimedPlannerJob();
    const complete = () =>
      completeJob(setup.deps, { jobId: job.id, claim, result: noChange, traceId }, signal);

    expect(await complete()).toMatchObject({ ok: false, error: { code: 'PlanNotProposed' } });
    setup.jobs.propose(job.id);
    expect((await complete()).ok).toBe(true);
    expect(setup.jobs.job(job.id)?.status).toBe('completed');
  });

  it('may fail without a plan', async () => {
    const { setup, job, claim } = await aClaimedPlannerJob();
    const result: StageJobResult = {
      outcome: 'failed',
      reason: 'agent_failed',
      message: 'The agent stopped.',
      change: null,
      test: null,
    };

    expect(
      (await completeJob(setup.deps, { jobId: job.id, claim, result, traceId }, signal)).ok,
    ).toBe(true);
  });

  it('has no change, ticket or branch', async () => {
    const { setup, job, claim } = await aClaimedPlannerJob();
    setup.jobs.propose(job.id);
    const wrongKind = { ok: false, error: { code: 'WrongJobKind' } };

    expect(
      await completeJob(setup.deps, { jobId: job.id, claim, result: succeeded, traceId }, signal),
    ).toMatchObject(wrongKind);
    expect(
      await readJobTicket(
        { ...setup.deps, reader: setup.jobs.reader },
        { orgId: setup.orgId, jobId: job.id, claim },
        signal,
      ),
    ).toMatchObject(wrongKind);
    expect(
      await pushRunBranch(setup.deps, { jobId: job.id, claim, bundlePath: 'run.bundle' }, signal),
    ).toMatchObject(wrongKind);
    expect(setup.branches.imported).toEqual([]);
  });
});

describe('pushRunBranch', () => {
  it('imports the bundle for the lease’s holder and answers what the import came to', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    setup.branches.next = { kind: 'imported', commit: pushedCommit };

    const pushed = await pushRunBranch(
      setup.deps,
      {
        jobId: job.id,
        claim: { holder: setup.alice, fencingToken: token(1) },
        bundlePath: 'example.bundle',
      },
      signal,
    );

    expect(pushed).toEqual({ ok: true, value: { kind: 'imported', commit: pushedCommit } });
    expect(setup.branches.imported).toEqual(['example.bundle']);
    expect(setup.tracer.spans.map((span) => span.name)).toContain('app.pushRunBranch');
  });

  it('imports nothing for a stale token', async () => {
    const setup = aSetup();
    setup.aJob();
    const first = await handedOver(setup, setup.alice, setup.bob);

    const pushed = await pushRunBranch(
      setup.deps,
      {
        jobId: first.job.id,
        claim: { holder: setup.alice, fencingToken: token(1) },
        bundlePath: 'example.bundle',
      },
      signal,
    );

    expect(pushed).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    expect(setup.branches.imported).toEqual([]);
  });
});

describe('recordProgress', () => {
  const message: ProgressEntry = { kind: 'message', text: 'Adding a greeting module.' };

  it('appends the batch to the job’s progress, recording no event', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    const write = { jobId: job.id, claim: { holder: setup.alice, fencingToken: token(1) } };

    expect(await recordProgress(setup.deps, { ...write, entries: [message] })).toEqual({
      ok: true,
      value: { stored: 1 },
    });
    expect(await recordProgress(setup.deps, { ...write, entries: [message, message] })).toEqual({
      ok: true,
      value: { stored: 2 },
    });
    expect(setup.jobs.progressOf(job.id)).toEqual([message, message, message]);
    expect(setup.jobs.events).toEqual(['StageJobClaimed']);
  });

  it('refuses a batch past the job’s limit, storing none of it', async () => {
    const setup = aSetup();
    setup.aJob();
    const { job } = await claimedBy(setup, setup.alice);
    const write = { jobId: job.id, claim: { holder: setup.alice, fencingToken: token(1) } };
    const batch = Array<ProgressEntry>(100).fill(message);
    for (let stored = 0; stored < 2_000; stored += batch.length) {
      expect((await recordProgress(setup.deps, { ...write, entries: batch })).ok).toBe(true);
    }

    expect(await recordProgress(setup.deps, { ...write, entries: [message] })).toMatchObject({
      ok: false,
      error: { code: 'ProgressLimitReached' },
    });
    expect(setup.jobs.progressOf(job.id)).toHaveLength(2_000);
  });

  it('refuses a stale token, storing nothing', async () => {
    const setup = aSetup();
    setup.aJob();
    const first = await handedOver(setup, setup.alice, setup.bob);

    expect(
      await recordProgress(setup.deps, {
        jobId: first.job.id,
        claim: { holder: setup.alice, fencingToken: token(1) },
        entries: [message],
      }),
    ).toMatchObject({ ok: false, error: { code: 'StaleLease' } });
    expect(setup.jobs.progressOf(first.job.id)).toEqual([]);
  });
});
