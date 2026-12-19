import {
  approveBriefPlan,
  failBriefPlanning,
  rejectBriefPlan,
  startPlannerAttempt,
  submitPlanBrief,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, parseCommitId } from '@crewboard/domain';
import { RunId, type BriefId, type OrgId, type ProjectId, type UserId } from '@crewboard/kernel';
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
} from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { withOrgTransaction } from '../transaction.ts';
import { createBriefReader } from './brief-reader.ts';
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

describe('plannerStoreIn', () => {
  it('queues a planner’s job, then records that planning failed', async () => {
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const briefId = await aBrief(postgres.owner, ids, { orgId, projectId, submittedBy: userId });
    const baseCommit = parseCommitId('ab'.repeat(20));
    if (!baseCommit.ok) {
      throw new Error('Expected a commit ID.');
    }
    const plannerDeps = (transaction: Parameters<typeof plannerStoreIn>[0]) => ({
      ...{ clock, ids, tracer: createRecordingTracer() },
      store: plannerStoreIn(transaction, eventStore),
    });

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
