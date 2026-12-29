import {
  approveBriefPlan,
  failBriefPlanning,
  projectNotFound,
  rejectBriefPlan,
  startPlannerAttempt,
  submitPlanBrief,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, parseCommitId } from '@crewboard/domain';
import {
  RunId,
  TicketId,
  type BriefId,
  type OrgId,
  type ProjectId,
  type UserId,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import {
  aBrief,
  aPlanProposal,
  aPopulatedOrganization,
  aQueuedPlannerJob,
  aReadyProject,
} from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { stringField } from '../rows.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { briefPageSql, createBriefReader, plannerRunSql } from './brief-reader.ts';
import { approvedTicketsSql } from './brief-rows.ts';
import { briefStoreIn, plannerStoreIn } from './brief-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(38));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const options = () => ({ signal: AbortSignal.timeout(20_000) });
const signal = AbortSignal.timeout(60_000);

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

interface AProposedBrief {
  readonly orgId: OrgId;
  readonly userId: UserId;
  readonly projectId: ProjectId;
  readonly briefId: BriefId;
}

/** A brief of a new organization's project, with the seed's one-ticket proposal `count` times. */
async function aProposedBrief(count = 1) {
  const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
  const briefId = await aBrief(postgres.owner, ids, { orgId, projectId, submittedBy: userId });
  const jobId = await aQueuedPlannerJob(postgres.owner, ids, {
    ...{ orgId, projectId, briefId, queuedAtEpochMs: clock.nowEpochMs() },
  });
  const proposals = [];
  for (let index = 0; index < count; index += 1) {
    proposals.push(await aPlanProposal(postgres.owner, ids, { orgId, projectId, briefId, jobId }));
  }
  const [first, latest] = proposals;
  if (first === undefined) {
    throw new Error('Expected a proposal.');
  }
  return {
    brief: { orgId, userId, projectId, briefId } satisfies AProposedBrief,
    first,
    latest: latest ?? first,
  };
}

const depsIn = (transaction: Parameters<typeof briefStoreIn>[0]) => ({
  clock,
  ids,
  tracer: createRecordingTracer(),
  store: briefStoreIn(transaction, eventStore),
});

async function count(orgId: OrgId, sql: string, values: readonly unknown[]): Promise<number> {
  const result = await postgres.owner.query<{ count: string }>(sql, [orgId, ...values]);
  return Number(result.rows[0]?.count);
}

describe('briefStoreIn', () => {
  it('stores a submitted brief, and reads it back', async () => {
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const submitted = await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) =>
        submitPlanBrief(depsIn(transaction), {
          ...{ projectId, submittedBy: userId, title: 'A notes page' },
          ...{ text: 'People keep notes.', traceId },
        }),
      options(),
    );
    if (!submitted.ok) {
      throw new Error(submitted.error.message);
    }

    const read = await createBriefReader({ pool: postgres.app, eventStore }).read(
      orgId,
      projectId,
      submitted.value.brief.id,
      signal,
    );
    expect(read).toMatchObject({
      ok: true,
      value: { brief: submitted.value.brief, latestProposal: undefined },
    });
  });

  it('creates the approved plan’s tickets Ready, with the plan’s events, in one transaction', async () => {
    const { brief, first } = await aProposedBrief();
    const approved = await withOrgTransaction(
      postgres.app,
      brief.orgId,
      (transaction) =>
        approveBriefPlan(depsIn(transaction), {
          ...{ projectId: brief.projectId, briefId: brief.briefId, proposalId: first },
          ...{ decidedBy: brief.userId, traceId },
        }),
      options(),
    );

    expect(approved).toMatchObject({ ok: true, value: { brief: { status: 'approved' } } });
    expect(
      await count(
        brief.orgId,
        "SELECT count(*) FROM tickets WHERE org_id = $1 AND status = 'Ready' AND project_id = $2",
        [brief.projectId],
      ),
    ).toBe(1);
    const events = await postgres.owner.query<{ type: string }>(
      `SELECT type FROM events WHERE org_id = $1 AND type IN
         ('plan.approved', 'ticket.created', 'ticket.marked_ready') ORDER BY seq`,
      [brief.orgId],
    );
    expect(events.rows.map((row) => row.type)).toEqual([
      'plan.approved',
      'ticket.created',
      'ticket.marked_ready',
    ]);
  });

  it('names the tickets an approval created, when read, listed or approved again', async () => {
    const { brief, first } = await aProposedBrief();
    const approve = () =>
      withOrgTransaction(
        postgres.app,
        brief.orgId,
        (transaction) =>
          approveBriefPlan(depsIn(transaction), {
            ...{ projectId: brief.projectId, briefId: brief.briefId, proposalId: first },
            ...{ decidedBy: brief.userId, traceId },
          }),
        options(),
      );
    const approved = await approve();
    if (!approved.ok) {
      throw new Error(approved.error.message);
    }
    const { ticketIds, ticketKeys } = approved.value;
    expect(ticketIds).toHaveLength(1);
    // The seed made the project's first two tickets.
    expect([...ticketKeys.values()]).toEqual(['EXAMPLE-3']);

    const reader = createBriefReader({ pool: postgres.app, eventStore });
    const read = await reader.read(brief.orgId, brief.projectId, brief.briefId, signal);
    expect(read).toMatchObject({ ok: true, value: { brief: { ticketIds }, ticketKeys } });
    const listed = await reader.list(
      brief.orgId,
      brief.projectId,
      { beforeId: undefined, limit: 10 },
      signal,
    );
    expect(listed.ok && listed.value.briefs).toContainEqual(
      expect.objectContaining({ id: brief.briefId, ticketIds }),
    );
    expect(listed.ok && listed.value.ticketKeys).toEqual(ticketKeys);
    expect(await approve()).toMatchObject({
      ...{ ok: true, value: { brief: { ticketIds }, ticketKeys } },
    });

    // Events of other kinds, so the planner has a reason to choose the partial index.
    await withOrgTransaction(
      postgres.app,
      brief.orgId,
      async (transaction) => {
        for (let n = 0; n < 3_000; n += 1) {
          const appended = await eventStore.append(transaction, {
            ...{ type: 'ticket.created', version: 1, traceId },
            actor: { kind: 'user', userId: brief.userId },
            payload: {
              ...{ org_id: brief.orgId, project_id: brief.projectId },
              ...{ ticket_id: TicketId.generate(ids), created_by: brief.userId },
            },
          });
          if (!appended.ok) {
            throw new Error(appended.error.message);
          }
        }
      },
      { signal, statementTimeoutMs: 10_000 },
    );
    await postgres.owner.query('ANALYZE events');

    const plan = await withOrgTransaction(
      postgres.app,
      brief.orgId,
      async (transaction) => {
        const explained = await queryRunnerOf(transaction).query(
          `EXPLAIN (ANALYZE, BUFFERS) ${approvedTicketsSql}`,
          [brief.orgId, [brief.briefId]],
        );
        return explained.rows.map((row) => stringField(row, 'QUERY PLAN')).join('\n');
      },
      { ...options(), access: 'snapshot' },
    );
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of approved briefs' tickets, as crewboard_app ---\n${plan}\n---\n`,
    );
    expect(plan).not.toContain('Seq Scan on events');
    const indexLine = plan
      .split('\n')
      .find((line) => line.includes('events_org_id_plan_approved_brief_id_idx'));
    expect(indexLine, 'the plan reads the approvals’ index').toBeDefined();
    expect(indexLine).toMatch(/\(actual time=[^)]*rows=[1-9]\d*/);
  }, 60_000);

  it('leaves nothing behind when the approval’s transaction fails after it', async () => {
    const { brief, first } = await aProposedBrief();
    // The populated organization's project already holds the seed's tickets.
    const projectTickets = () =>
      count(brief.orgId, 'SELECT count(*) FROM tickets WHERE org_id = $1 AND project_id = $2', [
        brief.projectId,
      ]);
    const ticketsBefore = await projectTickets();
    const failing = withOrgTransaction(
      postgres.app,
      brief.orgId,
      async (transaction) => {
        await approveBriefPlan(depsIn(transaction), {
          ...{ projectId: brief.projectId, briefId: brief.briefId, proposalId: first },
          ...{ decidedBy: brief.userId, traceId },
        });
        throw new Error('The idempotency record failed.');
      },
      options(),
    );

    await expect(failing).rejects.toThrow('The idempotency record failed.');
    expect(await projectTickets()).toBe(ticketsBefore);
    expect(
      await count(brief.orgId, 'SELECT count(*) FROM events WHERE org_id = $1 AND type = $2', [
        'plan.approved',
      ]),
    ).toBe(0);
    expect(
      await count(
        brief.orgId,
        "SELECT count(*) FROM briefs WHERE org_id = $1 AND id = $2 AND status = 'proposed'",
        [brief.briefId],
      ),
    ).toBe(1);
  });

  it('refuses the older proposal, and keeps a rejection’s reason', async () => {
    const { brief, first, latest } = await aProposedBrief(2);
    const decide = (proposalId: typeof first) =>
      withOrgTransaction(
        postgres.app,
        brief.orgId,
        (transaction) =>
          rejectBriefPlan(depsIn(transaction), {
            ...{ projectId: brief.projectId, briefId: brief.briefId, proposalId },
            ...{ decidedBy: brief.userId, traceId, reason: 'Split it.' },
          }),
        options(),
      );

    expect(await decide(first)).toMatchObject({
      ok: false,
      error: { code: 'ProposalSuperseded' },
    });
    expect(await decide(latest)).toMatchObject({
      ok: true,
      value: { brief: { status: 'rejected', reason: 'Split it.' } },
    });
  });
});

const baseCommit = parseCommitId('ab'.repeat(20));
if (!baseCommit.ok) {
  throw new Error('Expected a commit ID.');
}

const plannerDeps = (transaction: Parameters<typeof plannerStoreIn>[0]) => ({
  ...{ clock, ids, tracer: createRecordingTracer() },
  store: plannerStoreIn(transaction, eventStore),
});

describe('plannerStoreIn', () => {
  it('queues a planner’s job, then records that planning failed', async () => {
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const briefId = await aBrief(postgres.owner, ids, { orgId, projectId, submittedBy: userId });

    const started = await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) =>
        startPlannerAttempt(plannerDeps(transaction), {
          ...{
            orgId,
            projectId,
            briefId,
            runId: RunId.generate(ids),
            baseCommit: baseCommit.value,
          },
          ...{ taskToken: new Uint8Array([1, 2]), traceId },
        }),
      options(),
    );
    expect(started).toMatchObject({ ok: true, value: { kind: 'queued' } });
    expect(
      await count(
        orgId,
        "SELECT count(*) FROM stage_jobs WHERE org_id = $1 AND brief_id = $2 AND stage = 'plan'",
        [briefId],
      ),
    ).toBe(1);

    const failed = await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) => failBriefPlanning(plannerDeps(transaction), { briefId, traceId }),
      options(),
    );
    expect(failed).toEqual({ ok: true, value: { status: 'planning_failed' } });
  });
});

describe('createBriefReader', () => {
  const reader = () => createBriefReader({ pool: postgres.app, eventStore });

  it('names the run of the brief’s latest planner job, and records the trace that queued it', async () => {
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const briefId = await aBrief(postgres.owner, ids, { orgId, projectId, submittedBy: userId });
    const read = async () => {
      const snapshot = await reader().read(orgId, projectId, briefId, options().signal);
      if (!snapshot.ok) {
        throw new Error(snapshot.error.message);
      }
      return snapshot.value;
    };
    expect((await read()).plannerRunId).toBeUndefined();

    const runId = RunId.generate(ids);
    await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) =>
        startPlannerAttempt(plannerDeps(transaction), {
          ...{ orgId, projectId, briefId, runId, baseCommit: baseCommit.value },
          ...{ taskToken: new Uint8Array([1, 2]), traceId },
        }),
      options(),
    );

    expect((await read()).plannerRunId).toBe(runId);
    const stored = await postgres.owner.query<{ trace_id: string | null }>(
      'SELECT trace_id FROM stage_jobs WHERE org_id = $1 AND run_id = $2',
      [orgId, runId],
    );
    expect(stored.rows).toEqual([{ trace_id: traceId }]);
  });

  it('lists a project’s briefs newest first, a page at a time, and refuses another org’s project', async () => {
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const before = await reader().list(
      orgId,
      projectId,
      { beforeId: undefined, limit: 100 },
      options().signal,
    );
    const seeded = before.ok ? before.value.briefs.map((brief) => brief.id) : [];
    const submitted: BriefId[] = [];
    for (let index = 0; index < 3; index += 1) {
      clock.advanceMs(1);
      submitted.push(await aBrief(postgres.owner, ids, { orgId, projectId, submittedBy: userId }));
    }
    const newestFirst = [...submitted].reverse();

    const first = await reader().list(
      orgId,
      projectId,
      { beforeId: undefined, limit: 2 },
      options().signal,
    );
    expect(first).toMatchObject({ ok: true });
    expect(first.ok ? first.value.briefs.map((brief) => brief.id) : []).toEqual(
      newestFirst.slice(0, 2),
    );
    const second = await reader().list(
      orgId,
      projectId,
      { beforeId: newestFirst[1], limit: 10 },
      options().signal,
    );
    expect(second.ok ? second.value.briefs.map((brief) => brief.id) : []).toEqual([
      newestFirst[2],
      ...seeded,
    ]);

    const other = await aPopulatedOrganization(postgres.owner, ids);
    expect(
      await reader().list(
        other.orgId,
        projectId,
        { beforeId: undefined, limit: 2 },
        options().signal,
      ),
    ).toEqual({ ok: false, error: projectNotFound });
  });

  it('reads a page of briefs and a planner’s run through their indexes', async () => {
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    // Enough briefs and planner jobs that the planner prefers the indexes.
    let briefId: BriefId | undefined;
    for (let index = 0; index < 300; index += 1) {
      briefId = await aBrief(postgres.owner, ids, { orgId, projectId, submittedBy: userId });
      await aQueuedPlannerJob(postgres.owner, ids, {
        ...{ orgId, projectId, briefId },
        queuedAtEpochMs: clock.nowEpochMs(),
      });
    }
    // Newer briefs of other projects: with only one project, filtering on project_id would remove
    // nothing, and the smaller primary key would serve the page as well.
    for (const key of ['OTHERA', 'OTHERB', 'OTHERC', 'OTHERD', 'OTHERE']) {
      const otherProjectId = await aReadyProject(postgres.owner, ids, orgId, key);
      for (let index = 0; index < 300; index += 1) {
        await aBrief(postgres.owner, ids, {
          ...{ orgId, projectId: otherProjectId, submittedBy: userId },
        });
      }
    }
    await postgres.owner.query('ANALYZE briefs');
    await postgres.owner.query('ANALYZE stage_jobs');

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
        { ...options(), access: 'snapshot' },
      );
    const page = await explain(briefPageSql, [orgId, projectId, null, 51]);
    const planner = await explain(plannerRunSql, [orgId, briefId]);
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of the first page of a project's briefs, as crewboard_app, limit 51 ---\n${page}\n` +
        `--- EXPLAIN (ANALYZE, BUFFERS) of a brief's planner run, as crewboard_app ---\n${planner}\n---\n`,
    );
    expect(page).toContain('briefs_project_idx');
    expect(planner).toContain('stage_jobs_brief_idx');
  }, 120_000);
});
