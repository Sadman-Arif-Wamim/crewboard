import { createHash } from 'node:crypto';
import {
  claimNextJob,
  completeJob,
  releaseJob,
  renewJobLease,
  type FencedWrite,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, parseFencingToken, parseLeaseDuration } from '@crewboard/domain';
import { ProjectId, RunnerId, TicketId, type OrgId, type StageJobId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { anOrganization, aQueuedStageJob, aUser, exampleBaseCommit } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { createStageJobReader } from './stage-job-reader.ts';
import { nextClaimableSql, stageJobStoreIn } from './stage-job-store.ts';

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
  const aJob = (fencingToken = 0, ageMs = 0) =>
    aQueuedStageJob(postgres.owner, ids, {
      orgId,
      projectId,
      ticketId,
      queuedAtEpochMs: clock.nowEpochMs() - ageMs,
      fencingToken,
    });
  return { orgId, alice, bob, aJob };
}

function inOrg<T>(orgId: OrgId, work: (deps: ReturnType<typeof depsIn>) => Promise<T>) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) => work(depsIn(stageJobStoreIn(transaction, eventStore))),
    options(),
  );
}

function depsIn(store: ReturnType<typeof stageJobStoreIn>) {
  return { clock, ids, tracer: createRecordingTracer(), store, leaseDurationMs };
}

const claim = (orgId: OrgId, runnerId: RunnerId) =>
  inOrg(orgId, (deps) => claimNextJob(deps, { runnerId, traceId }));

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
    const [event] = await eventsOf(org.orgId);
    expect(event).toMatchObject({
      type: 'stage_job.claimed',
      actor: { kind: 'runner', runner_id: org.alice },
      payload: { job_id: oldest, runner_id: org.alice, fencing_token: 7, stage: 'build' },
    });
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
      const locked = await first.store.lockNextClaimable(clock.nowEpochMs());
      const second = await claim(org.orgId, org.bob);
      return { locked: locked?.id, second };
    });

    expect(answers).toEqual({ locked: job, second: { kind: 'none' } });
  });

  it('claims a job again once its lease runs out by the app’s clock', async () => {
    const org = await anOrganizationWithRunners();
    const job = await org.aJob();
    await claim(org.orgId, org.alice);
    expect(await claim(org.orgId, org.bob)).toEqual({ kind: 'none' });

    clock.advanceMs(30_000);
    const again = await claim(org.orgId, org.bob);

    expect(again).toMatchObject({ kind: 'claimed', job: { id: job } });
    expect(await storedJob(job)).toMatchObject({ fencing_token: 2, holder_runner_id: org.bob });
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

  it('complete the job with its outcome', async () => {
    const { orgId, alice, job, write } = await aClaimedJob();

    const completed = await inOrg(orgId, (deps) =>
      completeJob(deps, { ...write, outcome: 'failed', traceId }),
    );

    expect(completed).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(await storedJob(job)).toMatchObject({
      status: 'completed',
      outcome: 'failed',
      completed_by: alice,
      holder_runner_id: null,
    });
    expect((await eventsOf(orgId))[1]).toMatchObject({
      type: 'stage_job.completed',
      payload: { outcome: 'failed' },
    });
  });

  it('refuse a stale token, changing nothing', async () => {
    const { orgId, bob, job, write } = await aClaimedJob();
    clock.advanceMs(30_000);
    await claim(orgId, bob);
    const before = await storedJob(job);

    const answers = await inOrg(orgId, async (deps) => [
      await renewJobLease(deps, write),
      await releaseJob(deps, { ...write, reason: 'runner_error', traceId }),
      await completeJob(deps, { ...write, outcome: 'succeeded', traceId }),
    ]);

    expect(answers.map((answer) => (answer.ok ? 'ok' : answer.error.code))).toEqual([
      'StaleLease',
      'StaleLease',
      'StaleLease',
    ]);
    expect(await storedJob(job)).toEqual(before);
    expect((await eventsOf(orgId)).map((event) => event.type)).toEqual([
      'stage_job.claimed',
      'stage_job.claimed',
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
  it('prints its plan, as crewboard_app, with many jobs in two organizations', async () => {
    const busy = await anOrganizationWithRunners();
    const other = await anOrganizationWithRunners();
    for (let n = 0; n < 200; n += 1) {
      await busy.aJob(0, n);
      await other.aJob(0, n);
    }
    await postgres.owner.query('ANALYZE stage_jobs');

    const plan = await withOrgTransaction(
      postgres.app,
      busy.orgId,
      async (transaction) => {
        const rows = await queryRunnerOf(transaction).query(
          `EXPLAIN (ANALYZE, BUFFERS) ${nextClaimableSql}`,
          [busy.orgId, new Date(clock.nowEpochMs())],
        );
        return rows.rows
          .map((row) =>
            typeof row === 'object' && row !== null && 'QUERY PLAN' in row
              ? String(row['QUERY PLAN'])
              : '',
          )
          .join('\n');
      },
      options(),
    );
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of the stage-job claim, as crewboard_app ---\n${plan}\n---\n`,
    );
    expect(plan).toContain('Execution Time');
  });
});
