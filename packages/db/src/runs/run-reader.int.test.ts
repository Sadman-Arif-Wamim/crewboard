import {
  claimNextJob,
  completeJob,
  recordProgress,
  runJobNotFound,
  runNotFound,
  type FencedWrite,
} from '@crewboard/app';
import { createInMemoryRunBranches, createRecordingTracer } from '@crewboard/app/testing';
import {
  parseRunnerEngines,
  defaultRunnerEngines,
  eventCatalogue,
  parseCommitId,
  parseLeaseDuration,
  type ProgressEntry,
} from '@crewboard/domain';
import { RunId, StageJobId, type OrgId, type RunnerId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { stringField } from '../rows.ts';
import { progressStoreIn } from '../stage-jobs/progress-store.ts';
import { stageJobStoreIn } from '../stage-jobs/stage-job-store.ts';
import {
  anAgentProfile,
  anOrganization,
  aPairedRunner,
  aQueuedStageJob,
  aReadyProject,
  aTicket,
  aUser,
  manyProgressEntries,
  manyQueuedStageJobs,
} from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { createRunReader, progressPageSql, runJobsSql } from './run-reader.ts';

const startEpochMs = 1_800_000_000_000;
const clock = createManualClock({ startEpochMs });
const ids = createSeededIdGenerator(clock, createSeededRandom(53));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = AbortSignal.timeout(120_000);

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const leaseDurationMs = parsed(parseLeaseDuration(30_000));
const branches = createInMemoryRunBranches();

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

function inOrg<T>(
  orgId: OrgId,
  work: (deps: {
    readonly clock: typeof clock;
    readonly ids: typeof ids;
    readonly tracer: ReturnType<typeof createRecordingTracer>;
    readonly store: ReturnType<typeof stageJobStoreIn>;
    readonly progress: ReturnType<typeof progressStoreIn>;
    readonly branches: typeof branches.branches;
    readonly leaseDurationMs: typeof leaseDurationMs;
  }) => Promise<T>,
) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) =>
      work({
        clock,
        ids,
        tracer: createRecordingTracer(),
        store: stageJobStoreIn(transaction, eventStore),
        progress: progressStoreIn(transaction),
        branches: branches.branches,
        leaseDurationMs,
      }),
    { signal: AbortSignal.timeout(10_000) },
  );
}

/** A run of one queued build job, in a new organization with a paired runner. */
async function aRun() {
  const orgId = await anOrganization(postgres.owner, ids);
  const userId = await aUser(postgres.owner, ids);
  const projectId = await aReadyProject(postgres.owner, ids, orgId);
  const ticketId = await aTicket(postgres.owner, ids, { orgId, projectId });
  const runnerId = await aPairedRunner(postgres.owner, ids, { orgId, approvedBy: userId });
  const runId = RunId.generate(ids);
  const jobId = await aQueuedStageJob(postgres.owner, ids, {
    ...{ orgId, projectId, ticketId, runId },
    queuedAtEpochMs: clock.nowEpochMs() - 1_000,
  });
  return { orgId, userId, projectId, ticketId, runnerId, runId, jobId };
}

/** Claims the organization's next job for `runnerId`, and the fenced write of its lease. */
async function claimFor(orgId: OrgId, runnerId: RunnerId, jobId: StageJobId): Promise<FencedWrite> {
  const claimed = await inOrg(orgId, (deps) =>
    claimNextJob(deps, { runnerId, engines: defaultRunnerEngines, traceId }),
  );
  if (claimed.kind !== 'claimed' || claimed.job.id !== jobId) {
    throw new Error('Expected the run’s job to be claimed.');
  }
  return { jobId, claim: { holder: runnerId, fencingToken: claimed.job.lease.fencingToken } };
}

const reader = () => createRunReader({ pool: postgres.app, eventStore });

describe('createRunReader', () => {
  it('names the engines a queued job waits for only while no paired runner has one', async () => {
    const { orgId, runId, runnerId, userId } = await aRun();
    const waitingFor = async () =>
      parsed(await reader().read(orgId, runId, signal)).jobs[0].waitingFor;
    expect(await waitingFor()).toBeNull();
    await anAgentProfile(postgres.owner, { orgId, updatedBy: userId, builder: ['alt-sim'] });
    expect(await waitingFor()).toEqual(['alt-sim']);
    const both = parsed(parseRunnerEngines(['sim', 'alt-sim']));
    await inOrg(orgId, (deps) =>
      deps.store.recordReport(runnerId, {
        ...{ engines: both, downloadsDependencies: null, problem: null },
      }),
    );
    expect(await waitingFor()).toBeNull();
  });

  it('reads a run’s job, waiting for a runner, with no claim time yet', async () => {
    const { orgId, projectId, ticketId, runId, jobId } = await aRun();

    const read = parsed(await reader().read(orgId, runId, signal));

    expect(read).toMatchObject({ runId, projectId, subject: { kind: 'ticket', ticketId } });
    expect(read.ticket).toEqual({ key: 'PLAN-1', title: 'An example ticket' });
    expect(read.jobs).toHaveLength(1);
    expect(read.jobs[0]).toMatchObject({
      job: { id: jobId, status: 'queued', stage: 'build', attempt: 1 },
      leasedAtEpochMs: null,
      progressPrunedAtEpochMs: null,
      traceId: null,
    });
    expect(read.runnerNames.size).toBe(0);
  });

  it('names the runner holding the lease, and when it was granted', async () => {
    const { orgId, runnerId, runId, jobId } = await aRun();
    clock.advanceMs(5_000);
    await claimFor(orgId, runnerId, jobId);

    const read = parsed(await reader().read(orgId, runId, signal));

    expect(read.jobs[0]).toMatchObject({
      job: { status: 'leased', lease: { holder: runnerId } },
      leasedAtEpochMs: clock.nowEpochMs(),
    });
    expect([...read.runnerNames]).toEqual([[runnerId, 'example-runner']]);
  });

  it('refuses a run of another organization, as one that does not exist', async () => {
    const { runId } = await aRun();
    const other = await anOrganization(postgres.owner, ids);

    expect(await reader().read(other, runId, signal)).toEqual({ ok: false, error: runNotFound });
  });

  it('pages a job’s progress in order, and says when the job has ended', async () => {
    const { orgId, runnerId, runId, jobId } = await aRun();
    const write = await claimFor(orgId, runnerId, jobId);
    const entries: ProgressEntry[] = [
      { kind: 'message', text: '<img src=x onerror="alert(1)"> is only text' },
      {
        kind: 'tool_call',
        id: 'call-1',
        title: 'Run the tests',
        tool: 'execute',
        status: 'pending',
      },
      {
        kind: 'tool_call',
        id: 'call-1',
        title: 'Run the tests',
        tool: 'execute',
        status: 'completed',
      },
    ];
    await inOrg(orgId, (deps) => recordProgress(deps, { ...write, entries }));

    const first = parsed(
      await reader().readProgress(orgId, runId, jobId, { afterSeq: 0, limit: 2 }, signal),
    );
    expect(first.entries.map((entry) => [entry.seq, entry.entry])).toEqual([
      [1, entries[0]],
      [2, entries[1]],
    ]);
    expect(first.entries[0]?.recordedAtEpochMs).toBe(clock.nowEpochMs());
    expect(first.jobEnded).toBe(false);

    const commit = parsed(parseCommitId('ba5e'.padEnd(40, '1')));
    // A result with a commit is accepted only once the run's branch points at it.
    branches.setTip(jobId, commit);
    const completed = await inOrg(orgId, (deps) =>
      completeJob(
        deps,
        {
          ...write,
          result: {
            outcome: 'succeeded',
            change: {
              commit,
              diff: { filesChanged: 1, insertions: 1, deletions: 0 },
            },
            test: { status: 'passed', durationMs: 10, outputTail: '' },
          },
          traceId,
        },
        signal,
      ),
    );
    parsed(completed);
    const rest = parsed(
      await reader().readProgress(orgId, runId, jobId, { afterSeq: 2, limit: 2 }, signal),
    );
    expect(rest.entries.map((entry) => entry.seq)).toEqual([3]);
    expect(rest.jobEnded).toBe(true);
  });

  it('refuses a job that is not the run’s, and a run that does not exist', async () => {
    const { orgId, runId } = await aRun();
    const page = { afterSeq: 0, limit: 10 };

    expect(
      await reader().readProgress(orgId, runId, StageJobId.generate(ids), page, signal),
    ).toEqual({ ok: false, error: runJobNotFound });
    expect(
      await reader().readProgress(
        orgId,
        RunId.generate(ids),
        StageJobId.generate(ids),
        page,
        signal,
      ),
    ).toEqual({ ok: false, error: runNotFound });
  });

  it('reads a run and its progress through their indexes', async () => {
    const { orgId, projectId, ticketId, runId, jobId } = await aRun();
    // Enough rows that the planner prefers the indexes: other runs of the organization, and a
    // long session on another of its jobs as well as on this one.
    await manyQueuedStageJobs(postgres.owner, ids, { orgId, projectId, ticketId, count: 2_000 });
    const otherJob = await aQueuedStageJob(postgres.owner, ids, {
      ...{ orgId, projectId, ticketId },
      queuedAtEpochMs: clock.nowEpochMs(),
    });
    await manyProgressEntries(postgres.owner, { orgId, jobId, count: 2_000 });
    await manyProgressEntries(postgres.owner, { orgId, jobId: otherJob, count: 2_000 });
    await postgres.owner.query('ANALYZE stage_jobs');
    await postgres.owner.query('ANALYZE stage_job_progress');

    const explain = (sql: string, values: readonly unknown[]) =>
      withOrgTransaction(
        postgres.app,
        orgId,
        async (transaction) => {
          const plan = await queryRunnerOf(transaction).query(
            `EXPLAIN (ANALYZE, BUFFERS) ${sql}`,
            values,
          );
          return plan.rows.map((row) => stringField(row, 'QUERY PLAN')).join('\n');
        },
        { signal: AbortSignal.timeout(10_000), access: 'snapshot' },
      );
    const jobs = await explain(runJobsSql, [orgId, runId]);
    const progress = await explain(progressPageSql, [orgId, jobId, 1_000, 200]);
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of a run's jobs, as crewboard_app ---\n${jobs}\n` +
        `--- EXPLAIN (ANALYZE, BUFFERS) of a page of a job's progress, as crewboard_app, limit 200 ---\n${progress}\n---\n`,
    );
    expect(jobs).not.toContain('Seq Scan on stage_jobs');
    expect(progress).not.toContain('Seq Scan on stage_job_progress');
    expect(progress).toContain('stage_job_progress_pkey');
  }, 120_000);
});
