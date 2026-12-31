import { createHash } from 'node:crypto';
import {
  claimNextJob,
  completeJob,
  recordProgress,
  releaseJob,
  renewJobLease,
  type FencedWrite,
} from '@crewboard/app';
import { createInMemoryRunBranches, createRecordingTracer } from '@crewboard/app/testing';
import {
  agentRoles,
  parseRunnerEngines,
  defaultRunnerEngines,
  eventCatalogue,
  parseCommitId,
  parseFencingToken,
  parseLeaseDuration,
  type ProgressEntry,
  type StageJobResult,
} from '@crewboard/domain';
import { ProjectId, RunnerId, TicketId, type OrgId, type StageJobId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import {
  anAgentProfile,
  anOrganization,
  aQueuedStageJob,
  aUser,
  exampleBaseCommit,
  manyQueuedStageJobs,
} from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { stringField } from '../rows.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { progressStoreIn } from './progress-store.ts';
import { stageJobTimesSql } from '../runs/waiting.ts';
import { waitingRunsSql } from '../tickets/ticket-reader.ts';
import { createStageJobReader } from './stage-job-reader.ts';
import { nextDueSql, stageJobStoreIn, testsPassedOnBaseSql } from './stage-job-store.ts';

const startEpochMs = 1_800_000_000_000;
const clock = createManualClock({ startEpochMs });
const ids = createSeededIdGenerator(clock, createSeededRandom(31));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const options = () => ({ signal: AbortSignal.timeout(10_000) });

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const leaseDurationMs = parsed(parseLeaseDuration(30_000));

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

/** An organization with a project, a ticket and two paired runners. */
async function anOrganizationWithRunners() {
  const orgId = await anOrganization(postgres.owner, ids);
  const userId = await aUser(postgres.owner, ids);
  const projectId = ProjectId.generate(ids);
  const ticketId = TicketId.generate(ids);
  await postgres.owner.query(
    'INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)',
    [projectId, orgId, 'EXAMPLE', 'Example Project'],
  );
  await postgres.owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
     VALUES ($1, $2, $3, 'Add a health endpoint', '', 'backend', now())`,
    [ticketId, orgId, projectId],
  );
  const [alice, bob] = [RunnerId.generate(ids), RunnerId.generate(ids)];
  for (const [runnerId, name] of [
    [alice, 'runner-1'],
    [bob, 'runner-2'],
  ] as const) {
    await postgres.owner.query(
      `INSERT INTO runners (id, org_id, name, credential_hash, approved_by, paired_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, now(), now())`,
      [runnerId, orgId, name, createHash('sha256').update(runnerId).digest(), userId],
    );
  }
  const aJob = (fencingToken = 0, ageMs = 0, stage = 'build') =>
    aQueuedStageJob(postgres.owner, ids, {
      orgId,
      projectId,
      ticketId,
      queuedAtEpochMs: clock.nowEpochMs() - ageMs,
      fencingToken,
      stage,
    });
  /** The organization's profile lets only `alt-sim` build. */
  const onlyAltSimBuilds = () =>
    anAgentProfile(postgres.owner, { orgId, updatedBy: userId, builder: ['alt-sim'] });
  return { orgId, projectId, ticketId, alice, bob, aJob, onlyAltSimBuilds };
}

function inOrg<T>(orgId: OrgId, work: (deps: ReturnType<typeof depsIn>) => Promise<T>) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) => work(depsIn(transaction)),
    options(),
  );
}

/** Run branches whose tips the tests set; git itself is the server's concern. */
const branches = createInMemoryRunBranches();

function depsIn(transaction: Parameters<typeof stageJobStoreIn>[0]) {
  return {
    clock,
    ids,
    tracer: createRecordingTracer(),
    store: stageJobStoreIn(transaction, eventStore),
    progress: progressStoreIn(transaction),
    branches: branches.branches,
    leaseDurationMs,
  };
}

const signal = AbortSignal.timeout(60_000);

const pushedCommit = parsed(parseCommitId('ba5e'.padEnd(40, '1')));

const succeeded: StageJobResult = {
  outcome: 'succeeded',
  change: { commit: pushedCommit, diff: { filesChanged: 2, insertions: 7, deletions: 1 } },
  test: { status: 'passed', durationMs: 340, outputTail: '# pass 3\n# fail 0\n' },
  permissions: { allowed: 4, refused: 1 },
};

const claim = (orgId: OrgId, runnerId: RunnerId, engines = defaultRunnerEngines) =>
  inOrg(orgId, (deps) => claimNextJob(deps, { runnerId, engines, traceId }));

const bothEngines = parsed(parseRunnerEngines(['sim', 'alt-sim']));

async function storedJob(id: StageJobId) {
  const found = await postgres.owner.query<Record<string, unknown>>(
    `SELECT status, fencing_token, holder_runner_id, lease_expires_at, outcome, completed_by
     FROM stage_jobs WHERE id = $1`,
    [id],
  );
  return found.rows[0];
}

async function eventsOf(orgId: OrgId) {
  const found = await postgres.owner.query<{ type: string; actor: unknown; payload: unknown }>(
    'SELECT type, actor, payload FROM events WHERE org_id = $1 ORDER BY seq',
    [orgId],
  );
  return found.rows;
}

describe('claiming', () => {
  it('leases the oldest job above its starting token and records the claim', async () => {
    const org = await anOrganizationWithRunners();
    await org.aJob(0, 1_000);
    const oldest = await org.aJob(6, 5_000);

    const claimed = await claim(org.orgId, org.alice);

    expect(claimed).toMatchObject({ kind: 'claimed', job: { id: oldest } });
    expect(await storedJob(oldest)).toEqual({
      status: 'leased',
      fencing_token: 7,
      holder_runner_id: org.alice,
      lease_expires_at: new Date(startEpochMs + 30_000),
      outcome: null,
      completed_by: null,
    });
    const stored = await createStageJobReader({ pool: postgres.app }).findJob(
      org.orgId,
      oldest,
      signal,
    );
    expect(stored).toMatchObject({ contractVersion: 3 });
    const [event] = await eventsOf(org.orgId);
    expect(event).toMatchObject({
      type: 'stage_job.claimed',
      actor: { kind: 'runner', runner_id: org.alice },
      payload: {
        job_id: oldest,
        runner_id: org.alice,
        fencing_token: 7,
        stage: 'build',
        engine: 'sim',
      },
    });
  });

  it('records when the lease was granted, and keeps it once the job is released', async () => {
    const org = await anOrganizationWithRunners();
    const job = await org.aJob();
    clock.advanceMs(2_000);
    const claimedAt = new Date(clock.nowEpochMs());
    const leasedAt = async () =>
      (
        await postgres.owner.query<{ leased_at: Date | null }>(
          'SELECT leased_at FROM stage_jobs WHERE id = $1',
          [job],
        )
      ).rows[0]?.leased_at;
    expect(await leasedAt()).toBeNull();

    await claim(org.orgId, org.alice);
    expect(await leasedAt()).toEqual(claimedAt);

    clock.advanceMs(1_000);
    await inOrg(org.orgId, (deps) =>
      releaseJob(deps, {
        jobId: job,
        claim: { holder: org.alice, fencingToken: parsed(parseFencingToken(1)) },
        reason: 'shutdown',
        traceId,
      }),
    );
    expect(await leasedAt()).toEqual(claimedAt);
  });

  it('keeps the run’s limits, and renews no lease past the time it takes the job back', async () => {
    const org = await anOrganizationWithRunners();
    const jobId = await org.aJob();
    const claimed = await inOrg(org.orgId, (deps) =>
      claimNextJob(deps, {
        ...{ runnerId: org.alice, engines: defaultRunnerEngines, traceId },
        besideTurnMs: 60_000,
      }),
    );
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected a claim.');
    }
    const claimedAt = clock.nowEpochMs();
    const takeBackAt = claimedAt + 61 * 60_000;
    const stored = await postgres.owner.query<{ limits: unknown; take_back_at: Date }>(
      'SELECT limits, take_back_at FROM stage_jobs WHERE id = $1',
      [jobId],
    );
    expect(stored.rows[0]).toEqual({
      limits: { time_minutes: 60, steps: 300, output_mib: 64 },
      take_back_at: new Date(takeBackAt),
    });

    const claim = { holder: org.alice, fencingToken: claimed.job.lease.fencingToken };
    const renew = () => inOrg(org.orgId, (deps) => renewJobLease(deps, { jobId, claim }));
    while (clock.nowEpochMs() < takeBackAt - 20_000) {
      clock.advanceMs(20_000);
      expect((await renew()).ok).toBe(true);
    }
    expect((await storedJob(jobId))?.['lease_expires_at']).toEqual(new Date(takeBackAt));
    clock.advanceMs(takeBackAt - clock.nowEpochMs());
    expect(await renew()).toMatchObject({ ok: false, error: { code: 'LeaseExpired' } });
  }, 60_000);

  it('says whether an earlier run’s tests passed on the commit a job starts from', async () => {
    const org = await anOrganizationWithRunners();
    const { orgId, alice } = org;
    const built = await org.aJob();
    const claimed = await claim(orgId, alice);
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected a claim.');
    }
    const { job } = claimed;
    const { runId, lease } = job;
    const passedOn = (baseRunId: typeof runId | null, baseCommit = pushedCommit) =>
      inOrg(orgId, ({ store }) => store.testsPassedOnBase({ ...job, baseRunId, baseCommit }));
    expect(await passedOn(runId)).toBe(false);

    branches.setTip(built, pushedCommit);
    const write = {
      jobId: built,
      claim: { holder: alice, fencingToken: lease.fencingToken },
    };
    const done = await inOrg(orgId, (deps) =>
      completeJob(deps, { ...write, result: succeeded, traceId }, signal),
    );
    expect(done.ok).toBe(true);

    expect(await passedOn(runId)).toBe(true);
    expect(await passedOn(runId, parsed(parseCommitId(exampleBaseCommit)))).toBe(false);
    expect(await passedOn(null)).toBe(false);
  });

  it('never gives one job to two runners claiming at once', async () => {
    const org = await anOrganizationWithRunners();
    await org.aJob();

    const claims = await Promise.all(
      Array.from({ length: 10 }, (_, n) => claim(org.orgId, n % 2 === 0 ? org.alice : org.bob)),
    );

    expect(claims.filter((answer) => answer.kind === 'claimed')).toHaveLength(1);
    expect((await eventsOf(org.orgId)).map((event) => event.type)).toEqual(['stage_job.claimed']);
  });

  it('skips a job another claim has locked, without waiting for it', async () => {
    const org = await anOrganizationWithRunners();
    const job = await org.aJob();

    const answers = await inOrg(org.orgId, async (first) => {
      const locked = await first.store.lockNextDue(clock.nowEpochMs(), agentRoles);
      const second = await claim(org.orgId, org.bob);
      return { locked: locked?.id, second };
    });

    expect(answers).toEqual({ locked: job, second: { kind: 'none' } });
  });

  it('abandons a job whose lease ran out by the app’s clock, and claims the next', async () => {
    const org = await anOrganizationWithRunners();
    const lost = await org.aJob(0, 5_000);
    await claim(org.orgId, org.alice);
    expect(await claim(org.orgId, org.bob)).toEqual({ kind: 'none' });

    clock.advanceMs(30_000);
    const next = await org.aJob();
    expect(await claim(org.orgId, org.bob)).toMatchObject({ kind: 'claimed', job: { id: next } });

    expect(await storedJob(lost)).toMatchObject({
      status: 'abandoned',
      fencing_token: 1,
      holder_runner_id: null,
      outcome: null,
    });
    const job = await createStageJobReader({ pool: postgres.app }).findJob(
      org.orgId,
      lost,
      AbortSignal.timeout(10_000),
    );
    expect(job).toMatchObject({
      status: 'abandoned',
      reason: 'lease_expired',
      abandonedAtEpochMs: clock.nowEpochMs(),
    });
    expect((await eventsOf(org.orgId)).slice(1)).toMatchObject([
      {
        type: 'stage_job.abandoned',
        actor: { kind: 'system', component: 'pipeline' },
        payload: { job_id: lost, fencing_token: 1, reason: 'lease_expired' },
      },
      { type: 'stage_job.claimed', payload: { job_id: next } },
    ]);
  });
});

describe('claiming by role and engine', () => {
  const enginesOf = async (runnerId: RunnerId) =>
    (
      await postgres.owner.query<{ engines: string[] }>(
        'SELECT engines FROM runners WHERE id = $1',
        [runnerId],
      )
    ).rows[0]?.engines;

  it('gives a job to the one of two runners that has its role’s engine', async () => {
    const org = await anOrganizationWithRunners();
    await org.onlyAltSimBuilds();
    const build = await org.aJob(0, 5_000);
    const check = await org.aJob(0, 1_000, 'qa');

    // The simulated runner passes over the older job, which it cannot run.
    expect(await claim(org.orgId, org.alice)).toMatchObject({ engine: 'sim', job: { id: check } });
    expect(await claim(org.orgId, org.alice)).toEqual({ kind: 'none' });
    expect(await claim(org.orgId, org.bob, bothEngines)).toMatchObject({
      engine: 'alt-sim',
      job: { id: build, role: 'builder', engine: 'alt-sim', contractVersion: 3 },
    });
    expect((await eventsOf(org.orgId)).at(-1)).toMatchObject({
      type: 'stage_job.claimed',
      payload: { job_id: build, engine: 'alt-sim' },
    });
  });

  it('never gives it twice to runners claiming at once with either set', async () => {
    const org = await anOrganizationWithRunners();
    await org.onlyAltSimBuilds();
    await org.aJob();
    const claims = await Promise.all(
      Array.from({ length: 10 }, (_, n) =>
        n % 2 === 0 ? claim(org.orgId, org.alice) : claim(org.orgId, org.bob, bothEngines),
      ),
    );
    expect(claims.filter((answer) => answer.kind === 'claimed')).toHaveLength(1);
  });

  it('abandons an overdue job for a runner without its engine', async () => {
    const org = await anOrganizationWithRunners();
    await org.onlyAltSimBuilds();
    const job = await org.aJob();
    await claim(org.orgId, org.bob, bothEngines);
    clock.advanceMs(30_000);

    expect(await claim(org.orgId, org.alice)).toEqual({ kind: 'none' });

    expect(await storedJob(job)).toMatchObject({ status: 'abandoned', fencing_token: 1 });
  });

  it('keeps whether the runner downloads dependencies, and its problem until that is gone', async () => {
    const org = await anOrganizationWithRunners();
    const reported = async () =>
      (
        await postgres.owner.query<{ downloads_dependencies: boolean | null; problem: string }>(
          'SELECT downloads_dependencies, problem FROM runners WHERE id = $1',
          [org.bob],
        )
      ).rows[0];
    const said = (report: { downloadsDependencies?: boolean; problem?: 'sandbox_outdated' }) =>
      inOrg(org.orgId, (deps) =>
        claimNextJob(deps, {
          ...{ runnerId: org.bob, engines: defaultRunnerEngines, traceId },
          ...report,
        }),
      );
    expect(await reported()).toEqual({ downloads_dependencies: null, problem: null });
    await said({ downloadsDependencies: true, problem: 'sandbox_outdated' });
    expect(await reported()).toEqual({
      ...{ downloads_dependencies: true, problem: 'sandbox_outdated' },
    });
    await said({ downloadsDependencies: false });
    expect(await reported()).toEqual({ downloads_dependencies: false, problem: null });
  });

  it('keeps what the runner said last: a claim naming no engines is the simulated agent', async () => {
    const org = await anOrganizationWithRunners();
    expect(await enginesOf(org.bob)).toEqual(['sim']);
    await claim(org.orgId, org.bob, bothEngines);
    expect(await enginesOf(org.bob)).toEqual(['alt-sim', 'sim']);
    await claim(org.orgId, org.bob);
    expect(await enginesOf(org.bob)).toEqual(['sim']);
    await claim(org.orgId, org.bob, []);
    expect(await enginesOf(org.bob)).toEqual([]);
  });

  it('reads the role of a job stored without one from its stage', async () => {
    const org = await anOrganizationWithRunners();
    const jobs = [await org.aJob(0, 2_000), await org.aJob(0, 1_000, 'qa')];
    await postgres.owner.query('UPDATE stage_jobs SET role = NULL WHERE id = ANY($1)', [jobs]);
    expect(await claim(org.orgId, org.alice)).toMatchObject({ job: { role: 'builder' } });
    expect(await claim(org.orgId, org.alice)).toMatchObject({ job: { role: 'qa' } });
  });
});

describe('the fenced writes', () => {
  async function aClaimedJob() {
    const org = await anOrganizationWithRunners();
    const job = await org.aJob();
    await claim(org.orgId, org.alice);
    const write: FencedWrite = {
      jobId: job,
      claim: { holder: org.alice, fencingToken: parsed(parseFencingToken(1)) },
    };
    return { ...org, job, write };
  }

  it('renew the lease from now, recording nothing', async () => {
    const { orgId, job, write } = await aClaimedJob();
    clock.advanceMs(10_000);

    const renewed = await inOrg(orgId, (deps) => renewJobLease(deps, write));

    expect(renewed.ok).toBe(true);
    expect(await storedJob(job)).toMatchObject({
      lease_expires_at: new Date(clock.nowEpochMs() + 30_000),
    });
    expect(await eventsOf(orgId)).toHaveLength(1);
  });

  it('release the job to the queue with its reason', async () => {
    const { orgId, alice, job, write } = await aClaimedJob();

    const released = await inOrg(orgId, (deps) =>
      releaseJob(deps, { ...write, reason: 'shutdown', traceId }),
    );

    expect(released).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(await storedJob(job)).toMatchObject({ status: 'queued', fencing_token: 1 });
    expect((await eventsOf(orgId))[1]).toMatchObject({
      type: 'stage_job.released',
      actor: { kind: 'runner', runner_id: alice },
      payload: { reason: 'shutdown' },
    });
  });

  it('complete the job with its result, which reads back the same', async () => {
    const { orgId, alice, job, write } = await aClaimedJob();
    branches.setTip(job, pushedCommit);

    const completed = await inOrg(orgId, (deps) =>
      completeJob(deps, { ...write, result: succeeded, traceId }, signal),
    );

    expect(completed).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(await storedJob(job)).toMatchObject({
      status: 'completed',
      outcome: 'succeeded',
      completed_by: alice,
      holder_runner_id: null,
    });
    expect((await eventsOf(orgId))[1]).toMatchObject({
      type: 'stage_job.completed',
      payload: { outcome: 'succeeded' },
    });
    expect(
      await createStageJobReader({ pool: postgres.app }).findJob(orgId, job, signal),
    ).toMatchObject({ status: 'completed', result: succeeded });
  });

  it('store progress in order, with the lease’s token, and no event', async () => {
    const { orgId, job, write } = await aClaimedJob();
    const message: ProgressEntry = { kind: 'message', text: 'Adding a greeting module.' };
    const tool: ProgressEntry = {
      kind: 'tool_call',
      id: 'call-1',
      title: 'Write src/greeting.js',
      tool: 'edit',
      status: 'completed',
    };

    await inOrg(orgId, (deps) => recordProgress(deps, { ...write, entries: [message, tool] }));
    await inOrg(orgId, (deps) => recordProgress(deps, { ...write, entries: [message] }));

    const stored = await postgres.owner.query<Record<string, unknown>>(
      'SELECT seq, fencing_token, kind, body FROM stage_job_progress WHERE job_id = $1 ORDER BY seq',
      [job],
    );
    expect(stored.rows).toEqual([
      { seq: 1, fencing_token: 1, kind: 'message', body: message },
      { seq: 2, fencing_token: 1, kind: 'tool_call', body: tool },
      { seq: 3, fencing_token: 1, kind: 'message', body: message },
    ]);
    expect(await eventsOf(orgId)).toHaveLength(1);
  });

  it('refuse the old holder once its overdue job is abandoned, changing nothing', async () => {
    const { orgId, bob, job, write } = await aClaimedJob();
    clock.advanceMs(30_000);
    // Another runner's claim ends the overdue job. It never leases that job again.
    expect(await claim(orgId, bob)).toEqual({ kind: 'none' });
    const before = await storedJob(job);
    expect(before).toMatchObject({
      status: 'abandoned',
      fencing_token: 1,
      holder_runner_id: null,
      outcome: null,
    });

    const answers = await inOrg(orgId, async (deps) => [
      await renewJobLease(deps, write),
      await releaseJob(deps, { ...write, reason: 'runner_error', traceId }),
      await completeJob(deps, { ...write, result: succeeded, traceId }, signal),
    ]);

    expect(answers.map((answer) => (answer.ok ? 'ok' : answer.error.code))).toEqual([
      'StaleLease',
      'StaleLease',
      'StaleLease',
    ]);
    expect(await storedJob(job)).toEqual(before);
    expect((await eventsOf(orgId)).map((event) => event.type)).toEqual([
      'stage_job.claimed',
      'stage_job.abandoned',
    ]);
  });
});

describe('createStageJobReader', () => {
  it('reads a job with its base commit, as its organization sees it', async () => {
    const { orgId, aJob } = await anOrganizationWithRunners();
    const other = await anOrganizationWithRunners();
    const jobId = await aJob(3);
    const reader = createStageJobReader({ pool: postgres.app });

    expect(await reader.findJob(orgId, jobId, AbortSignal.timeout(10_000))).toMatchObject({
      id: jobId,
      status: 'queued',
      baseCommit: exampleBaseCommit,
      lease: { status: 'available', fencingToken: 3 },
    });
    expect(await reader.findJob(other.orgId, jobId, AbortSignal.timeout(10_000))).toBeUndefined();
  });

  it('reads a job with its ticket’s text, as its organization sees it', async () => {
    const { orgId, aJob } = await anOrganizationWithRunners();
    const other = await anOrganizationWithRunners();
    const jobId = await aJob();
    await postgres.owner.query('UPDATE tickets SET acceptance_criteria = $2 WHERE org_id = $1', [
      ...[orgId, ['It answers, with 200']],
    ]);
    const reader = createStageJobReader({ pool: postgres.app });

    expect(await reader.findJobWithTicket(orgId, jobId, AbortSignal.timeout(10_000))).toMatchObject(
      {
        job: { id: jobId, status: 'queued' },
        ticket: {
          ...{ key: 'EXAMPLE-1', title: 'Add a health endpoint', description: '' },
          ...{ acceptanceCriteria: ['It answers, with 200'], lane: 'backend', notes: null },
        },
      },
    );
    expect(
      await reader.findJobWithTicket(other.orgId, jobId, AbortSignal.timeout(10_000)),
    ).toBeUndefined();
  });

  it('refuses a new job without a base commit, or with one that is not a commit ID', async () => {
    const { orgId, aJob } = await anOrganizationWithRunners();
    const jobId = await aJob();
    const [job] = (
      await postgres.owner.query<Record<string, unknown>>(
        'SELECT project_id, ticket_id FROM stage_jobs WHERE id = $1',
        [jobId],
      )
    ).rows;
    for (const baseCommit of [null, 'not-a-commit']) {
      await expect(
        postgres.owner.query(
          `INSERT INTO stage_jobs (
             id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at,
             status, fencing_token
           )
           VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'build', 1, $4, now(), 'queued', 0)`,
          [orgId, job?.['project_id'], job?.['ticket_id'], baseCommit],
        ),
      ).rejects.toThrow(/violates check constraint/);
    }
  });
});

describe('the claim query', () => {
  /** Runs the claim's query under EXPLAIN as crewboard_app, prints its plan and answers it. */
  async function printPlan(orgId: OrgId, what: string): Promise<string> {
    await postgres.owner.query('ANALYZE stage_jobs');
    const plan = await withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        const rows = await queryRunnerOf(transaction).query(
          `EXPLAIN (ANALYZE, BUFFERS) ${nextDueSql}`,
          [orgId, new Date(clock.nowEpochMs()), ['planner', 'qa']],
        );
        return rows.rows.map((row) => stringField(row, 'QUERY PLAN')).join('\n');
      },
      options(),
    );
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of the stage-job claim, ${what} ---\n${plan}\n---\n`,
    );
    return plan;
  }

  it('prints its plan with jobs of every kind in two organizations', async () => {
    const busy = await anOrganizationWithRunners();
    const other = await anOrganizationWithRunners();
    for (let n = 0; n < 200; n += 1) {
      await busy.aJob(0, n, n % 2 === 0 ? 'build' : 'qa');
      await other.aJob(0, n);
    }
    expect(await printPlan(busy.orgId, 'half of the queue for its roles')).toContain(
      'Execution Time',
    );
  });

  it('is not the only one: the reads of one run’s jobs print their plans, which use an index', async () => {
    const org = await anOrganizationWithRunners();
    const { orgId, projectId, ticketId } = org;
    await manyQueuedStageJobs(postgres.owner, ids, { orgId, projectId, ticketId, count: 5_000 });
    await postgres.owner.query('ANALYZE stage_jobs');
    const found = await postgres.owner.query<{ run_id: string }>(
      'SELECT run_id FROM stage_jobs WHERE org_id = $1 LIMIT 20',
      [orgId],
    );
    const runIds = found.rows.map((row) => row.run_id);
    for (const [what, sql, values] of [
      ['whether tests passed on a commit', testsPassedOnBaseSql, [runIds[0], exampleBaseCommit]],
      ['how long a stage waited', stageJobTimesSql, [runIds[0], 'build']],
      ['which of 20 runs wait', waitingRunsSql, [runIds]],
    ] as const) {
      const plan = await withOrgTransaction(
        postgres.app,
        orgId,
        async (transaction) => {
          const rows = await queryRunnerOf(transaction).query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, [
            orgId,
            ...values,
          ]);
          return rows.rows.map((row) => stringField(row, 'QUERY PLAN')).join('\n');
        },
        options(),
      );
      process.stdout.write(`\n--- EXPLAIN (ANALYZE, BUFFERS) of ${what} ---\n${plan}\n---\n`);
      expect(plan).not.toContain('Seq Scan on stage_jobs');
    }
  });

  it('prints its plan with 5,000 waiting jobs the runner has no engine for', async () => {
    const org = await anOrganizationWithRunners();
    const { orgId, projectId, ticketId } = org;
    await manyQueuedStageJobs(postgres.owner, ids, { orgId, projectId, ticketId, count: 5_000 });
    expect(await printPlan(orgId, 'none of 5,000 for its roles')).toContain('Execution Time');
  });
});
