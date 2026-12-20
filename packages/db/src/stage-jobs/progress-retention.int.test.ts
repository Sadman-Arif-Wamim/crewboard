import { type OrgId, type ProjectId, type TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import {
  anEndedStageJob,
  anOrganization,
  aPairedRunner,
  aQueuedStageJob,
  aReadyProject,
  aTicket,
  aUser,
  manyEndedStageJobs,
  manyProgressEntries,
} from '../test-support/seed.ts';
import { deleteOldRunProgress } from './progress-retention.ts';

const dayMs = 86_400_000;
const nowMs = Date.now();
const clock = createManualClock({ startEpochMs: nowMs });
const ids = createSeededIdGenerator(clock, createSeededRandom(77));
/** Jobs that ended before this are old enough to lose their progress. */
const cutoffMs = nowMs - 30 * dayMs;
const longAgoMs = nowMs - 90 * dayMs;
const recentMs = nowMs - 10 * dayMs;
const signal = AbortSignal.timeout(120_000);

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

interface Scene {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly runnerId: Awaited<ReturnType<typeof aPairedRunner>>;
}

async function aScene(key: string): Promise<Scene> {
  const orgId = await anOrganization(postgres.owner, ids);
  const userId = await aUser(postgres.owner, ids);
  const projectId = await aReadyProject(postgres.owner, ids, orgId, key);
  const ticketId = await aTicket(postgres.owner, ids, { orgId, projectId });
  const runnerId = await aPairedRunner(postgres.owner, ids, { orgId, approvedBy: userId });
  return { orgId, projectId, ticketId, runnerId };
}

const prune = (maxRows: number) =>
  deleteOldRunProgress(postgres.worker, {
    finishedBeforeMs: cutoffMs,
    clearedAtMs: nowMs,
    maxRows,
    signal,
  });

/** Runs batches until one does nothing, as the worker does, and returns each batch's counts. */
async function pruneUntilDone(maxRows: number) {
  const batches = [];
  for (;;) {
    const batch = await prune(maxRows);
    batches.push(batch);
    if (batch.rowsDeleted + batch.jobsCleared === 0) {
      return batches;
    }
  }
}

async function progressCount(orgId: OrgId, jobId: string): Promise<number> {
  const result = await postgres.owner.query<{ count: string }>(
    'SELECT count(*) FROM stage_job_progress WHERE org_id = $1 AND job_id = $2',
    [orgId, jobId],
  );
  return Number(result.rows[0]?.count);
}

async function prunedAt(orgId: OrgId, jobId: string): Promise<Date | null> {
  const result = await postgres.owner.query<{ progress_pruned_at: Date | null }>(
    'SELECT progress_pruned_at FROM stage_jobs WHERE org_id = $1 AND id = $2',
    [orgId, jobId],
  );
  return result.rows[0]?.progress_pruned_at ?? null;
}

describe('deleteOldRunProgress', () => {
  it('deletes the progress of old completed and abandoned jobs in every organization, and marks them', async () => {
    const first = await aScene('ONE');
    const second = await aScene('TWO');
    const completed = await anEndedStageJob(postgres.owner, ids, {
      ...first,
      endedAtEpochMs: longAgoMs,
      progressEntries: 5,
      completedBy: first.runnerId,
    });
    const abandoned = await anEndedStageJob(postgres.owner, ids, {
      ...second,
      endedAtEpochMs: longAgoMs,
      progressEntries: 3,
    });

    await pruneUntilDone(1_000);

    expect(await progressCount(first.orgId, completed)).toBe(0);
    expect(await progressCount(second.orgId, abandoned)).toBe(0);
    expect((await prunedAt(first.orgId, completed))?.getTime()).toBe(nowMs);
    expect((await prunedAt(second.orgId, abandoned))?.getTime()).toBe(nowMs);
  });

  it('keeps the progress of jobs that ended after the cutoff, and of jobs that have not ended', async () => {
    const scene = await aScene('KEEP');
    const recent = await anEndedStageJob(postgres.owner, ids, {
      ...scene,
      endedAtEpochMs: recentMs,
      progressEntries: 4,
    });
    const justBefore = await anEndedStageJob(postgres.owner, ids, {
      ...scene,
      endedAtEpochMs: cutoffMs - 1,
      progressEntries: 2,
    });
    const atCutoff = await anEndedStageJob(postgres.owner, ids, {
      ...scene,
      endedAtEpochMs: cutoffMs,
      progressEntries: 2,
    });
    const open = await aQueuedStageJob(postgres.owner, ids, {
      ...scene,
      queuedAtEpochMs: longAgoMs,
    });
    await manyProgressEntries(postgres.owner, { orgId: scene.orgId, jobId: open, count: 6 });

    await pruneUntilDone(1_000);

    expect(await progressCount(scene.orgId, recent)).toBe(4);
    expect(await progressCount(scene.orgId, atCutoff)).toBe(2);
    expect(await progressCount(scene.orgId, open)).toBe(6);
    expect(await progressCount(scene.orgId, justBefore)).toBe(0);
    expect(await prunedAt(scene.orgId, recent)).toBeNull();
    expect(await prunedAt(scene.orgId, open)).toBeNull();
  });

  it('deletes at most one batch of entries, marks a job only once none is left, and then does nothing', async () => {
    const scene = await aScene('BATCH');
    const job = await anEndedStageJob(postgres.owner, ids, {
      ...scene,
      endedAtEpochMs: longAgoMs,
      progressEntries: 6,
    });

    expect(await prune(4)).toEqual({ rowsDeleted: 4, jobsCleared: 0 });
    expect(await progressCount(scene.orgId, job)).toBe(2);
    expect(await prunedAt(scene.orgId, job)).toBeNull();
    // The last batch is exactly full of what remained; the page right after the end is empty.
    expect(await prune(2)).toEqual({ rowsDeleted: 2, jobsCleared: 1 });
    expect(await prunedAt(scene.orgId, job)).not.toBeNull();
    expect(await prune(2)).toEqual({ rowsDeleted: 0, jobsCleared: 0 });
  });

  it('marks an old job that never reported anything', async () => {
    const scene = await aScene('NONE');
    const job = await anEndedStageJob(postgres.owner, ids, {
      ...scene,
      endedAtEpochMs: longAgoMs,
      progressEntries: 0,
    });

    await pruneUntilDone(1_000);

    expect(await prunedAt(scene.orgId, job)).not.toBeNull();
  });

  it('does not touch the progress of a job again once it is marked', async () => {
    const scene = await aScene('AGAIN');
    const job = await anEndedStageJob(postgres.owner, ids, {
      ...scene,
      endedAtEpochMs: longAgoMs,
      progressEntries: 1,
    });
    await pruneUntilDone(1_000);
    const marked = await prunedAt(scene.orgId, job);

    await pruneUntilDone(1_000);

    expect(await prunedAt(scene.orgId, job)).toEqual(marked);
  });

  it('refuses a cutoff inside the last day', async () => {
    await expect(
      deleteOldRunProgress(postgres.worker, {
        finishedBeforeMs: nowMs - 1_000,
        clearedAtMs: nowMs,
        maxRows: 10,
        signal,
      }),
    ).rejects.toThrow(/last day/);
  });

  it('refuses a batch size outside 1 to 10000', async () => {
    await expect(prune(0)).rejects.toThrow(/batch size/);
    await expect(prune(10_001)).rejects.toThrow(/batch size/);
  });

  it('cannot be called by the server’s role, nor by anyone else', async () => {
    await expect(
      deleteOldRunProgress(postgres.app, {
        finishedBeforeMs: cutoffMs,
        clearedAtMs: nowMs,
        maxRows: 10,
        signal,
      }),
    ).rejects.toThrow(/permission denied/);
    const privileges = await postgres.owner.query<{ role: string; allowed: boolean }>(
      `SELECT role.rolname AS role,
         has_function_privilege(
           role.oid, 'public.crewboard_delete_old_run_progress(timestamptz, timestamptz, integer)', 'EXECUTE'
         ) AS allowed
       FROM pg_roles AS role WHERE role.rolname IN ('crewboard_app', 'crewboard_worker') ORDER BY 1`,
    );
    expect(privileges.rows).toEqual([
      { role: 'crewboard_app', allowed: false },
      { role: 'crewboard_worker', allowed: true },
    ]);
    const publicExecute = await postgres.owner.query<{ acl: string | null }>(
      `SELECT proacl::text AS acl FROM pg_proc WHERE proname = 'crewboard_delete_old_run_progress'`,
    );
    expect(publicExecute.rows[0]?.acl).not.toMatch(/(^|[{,])=X/);
  });

  it('pins its search path to the system catalogue', async () => {
    const config = await postgres.owner.query<{ config: string[] }>(
      `SELECT proconfig AS config FROM pg_proc WHERE proname = 'crewboard_delete_old_run_progress'`,
    );
    expect(config.rows[0]?.config).toEqual(['search_path=pg_catalog, pg_temp']);
  });

  it('keeps crewboard_worker under row-level security like the server’s role', async () => {
    const role = await postgres.owner.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'crewboard_worker'",
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  });

  it('picks its jobs through the index, as this plan shows', async () => {
    const scene = await aScene('PLAN');
    await manyEndedStageJobs(postgres.owner, ids, {
      ...scene,
      endedAtEpochMs: longAgoMs,
      count: 5_000,
    });
    await manyEndedStageJobs(postgres.owner, ids, {
      ...scene,
      endedAtEpochMs: recentMs,
      count: 5_000,
    });
    await postgres.owner.query('ANALYZE stage_jobs');

    const plan = await postgres.owner.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT job.org_id, job.id
       FROM stage_jobs AS job
       WHERE job.progress_pruned_at IS NULL
         AND job.status IN ('completed', 'abandoned')
         AND coalesce(job.completed_at, job.abandoned_at) < $1
       ORDER BY coalesce(job.completed_at, job.abandoned_at), job.org_id, job.id
       LIMIT 100
       FOR UPDATE SKIP LOCKED`.replace('$1', `'${new Date(cutoffMs).toISOString()}'`),
    );
    const text = plan.rows.map((row) => row['QUERY PLAN']).join('\n');
    // Printed for the pull request description (engineering standards, data access).
    console.info(`EXPLAIN (ANALYZE, BUFFERS) of the retention batch's job pick:\n${text}`);
    expect(text).toContain('stage_jobs_progress_prune_idx');
    expect(text).not.toContain('Sort');
  });
});
