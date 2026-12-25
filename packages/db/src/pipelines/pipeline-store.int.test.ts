// The pipeline's use cases over real Postgres, as crewboard_app: each step commits with its
// events, in the shapes the event catalogue accepts, and the database agrees with the domain about
// every change of status.
import {
  blockTicket,
  enterStage,
  finishTicket,
  startStageAttempt,
  type PipelineDeps,
  type TicketPosition,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, parseCommitId, type CommitId } from '@crewboard/domain';
import { TicketId, type OrgId, type ProjectId, type Result, type RunId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { aPairedRunner, aPopulatedOrganization, exampleBaseCommit } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { createTicketReader } from '../tickets/ticket-reader.ts';
import { withOrgTransaction, type OrgTransaction } from '../transaction.ts';
import { pipelineStoreIn, readStageAttempt } from './pipeline-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(33));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const ready: TicketPosition = { status: 'Ready', runId: null };
const taskToken = new Uint8Array([1, 0, 255]);

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const commit: CommitId = parsed(parseCommitId(exampleBaseCommit));

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

function runOf(position: TicketPosition): RunId {
  if (position.runId === null) {
    throw new Error('Expected a run.');
  }
  return position.runId;
}

/** A ready ticket in an organization of its own, and ways to take its pipeline's steps. */
async function aReadyTicket() {
  const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
  const ticketId = await insertTicket(orgId, projectId);
  const inOrg = <T>(work: (deps: PipelineDeps, transaction: OrgTransaction) => Promise<T>) =>
    withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) =>
        work(
          {
            ...{ clock, ids, tracer: createRecordingTracer() },
            store: pipelineStoreIn(transaction, eventStore),
          },
          transaction,
        ),
      { signal: AbortSignal.timeout(10_000) },
    );
  const at = { projectId, ticketId, traceId };
  const enter = (from: TicketPosition, role: 'build' | 'qa' | 'human', sentBack = false) =>
    inOrg((deps) => enterStage(deps, { ...at, from, role, sentBack }));
  const start = (runId: RunId, stage: 'build' | 'qa', baseRunId: RunId | null = null) =>
    inOrg((deps) =>
      startStageAttempt(deps, {
        ...{ ...at, orgId, runId, stage, role: stage, returnedBy: null, taskToken },
        base: { commit, runId: baseRunId },
      }),
    );
  const events = async () =>
    (
      await postgres.owner.query<{ type: string; actor: unknown; payload: unknown }>(
        `SELECT type, actor, payload FROM events
         WHERE org_id = $1 AND payload ->> 'ticket_id' = $2 ORDER BY seq`,
        [orgId, ticketId],
      )
    ).rows;
  const row = async () =>
    (
      await postgres.owner.query<Record<string, unknown>>(
        'SELECT status, status_since, run_id, approved_by, block_reason FROM tickets WHERE id = $1',
        [ticketId],
      )
    ).rows[0];
  return { orgId, userId, projectId, ticketId, at, inOrg, enter, start, events, row };
}

async function insertTicket(orgId: OrgId, projectId: ProjectId): Promise<TicketId> {
  const id = TicketId.generate(ids);
  await postgres.owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at, status,
       status_since)
     VALUES ($1, $2, $3, 'Add a greeting', '', 'backend', now(), 'Ready', now())`,
    [id, orgId, projectId],
  );
  return id;
}

describe('a ticket’s pipeline in Postgres', () => {
  it('takes a ticket from ready to done, through QA and back, recording every step', async () => {
    const ticket = await aReadyTicket();
    const build = parsed(await ticket.enter(ready, 'build'));
    const qa = parsed(await ticket.enter(build, 'qa'));
    const rebuild = parsed(await ticket.enter(qa, 'build', true));
    const again = parsed(await ticket.enter(rebuild, 'qa'));
    const review = parsed(await ticket.enter(again, 'human'));
    const changes = parsed(await ticket.enter(review, 'build', true));
    const direct = parsed(await ticket.enter(changes, 'human'));
    const resumed = parsed(await ticket.enter(direct, 'build'));
    parsed(
      await ticket.inOrg((deps) =>
        finishTicket(deps, { ...ticket.at, from: resumed, approvedBy: ticket.userId }),
      ),
    );

    expect(await ticket.row()).toEqual({
      status: 'Done',
      status_since: new Date(clock.nowEpochMs()),
      run_id: null,
      approved_by: ticket.userId,
      block_reason: null,
    });
    const base = {
      org_id: ticket.orgId,
      project_id: ticket.projectId,
      ticket_id: ticket.ticketId,
    };
    const pipeline = { kind: 'system', component: 'pipeline' };
    const by = (type: string, extra = {}, actor: unknown = pipeline) => ({
      ...{ type, actor, payload: { ...base, ...extra } },
    });
    expect(await ticket.events()).toEqual([
      by('ticket.started', { run_id: build.runId }),
      by('ticket.submitted_for_qa', { run_id: qa.runId }),
      by('ticket.failed_qa', { run_id: rebuild.runId }),
      by('ticket.submitted_for_qa', { run_id: again.runId }),
      by('ticket.passed_qa'),
      by('ticket.changes_requested', { run_id: changes.runId }),
      by('ticket.submitted_for_review'),
      by('ticket.work_resumed', { run_id: resumed.runId }),
      by('ticket.submitted_for_review'),
      by(
        'ticket.approved',
        { approved_by: ticket.userId },
        { kind: 'user', user_id: ticket.userId },
      ),
      by('ticket.done'),
    ]);
  });

  it('queues an attempt with its token, abandons it for the next, and blocks with no job open', async () => {
    const ticket = await aReadyTicket();
    const build = parsed(await ticket.enter(ready, 'build'));
    const first = parsed(await ticket.start(runOf(build), 'build'));
    const second = parsed(await ticket.start(runOf(build), 'build', runOf(build)));

    const read = (jobId: string) =>
      ticket.inOrg((_deps, transaction) => readStageAttempt(transaction, jobId));
    expect(await read(first.jobId)).toMatchObject({
      taskToken,
      job: { status: 'abandoned', reason: 'superseded', attempt: 1, baseRunId: null },
    });
    expect(await read(second.jobId)).toMatchObject({
      job: { status: 'queued', attempt: 2, baseCommit: commit, baseRunId: build.runId },
    });

    const block = () =>
      ticket.inOrg((deps) => blockTicket(deps, { ...ticket.at, reason: 'The build failed.' }));
    parsed(await block());
    parsed(await block());
    expect(await read(second.jobId)).toMatchObject({ job: { status: 'abandoned' } });
    expect(await ticket.row()).toMatchObject({
      ...{ status: 'Blocked', run_id: null, block_reason: 'The build failed.' },
    });
    expect((await ticket.events()).map((event) => event.type)).toEqual([
      'ticket.started',
      'stage_job.queued',
      'stage_job.abandoned',
      'stage_job.queued',
      'stage_job.abandoned',
      'ticket.blocked',
    ]);
    const other = await aReadyTicket();
    expect(
      await other.inOrg((_deps, transaction) => readStageAttempt(transaction, first.jobId)),
    ).toBeUndefined();
  });

  it('says how long a stage has waited, and shows it on the ticket', async () => {
    const ticket = await aReadyTicket();
    const build = parsed(await ticket.enter(ready, 'build'));
    const runId = runOf(build);
    parsed(await ticket.start(runId, 'build'));
    clock.advanceMs(60_000);
    const waited = () =>
      ticket.inOrg((deps) => deps.store.stageWait(runId, 'build', clock.nowEpochMs()));
    const reader = createTicketReader({ pool: postgres.app, eventStore });
    const shown = async () =>
      parsed(
        await reader.get(
          ...([
            ticket.orgId,
            ticket.projectId,
            ticket.ticketId,
            AbortSignal.timeout(10_000),
          ] as const),
        ),
      ).waiting;

    // The organization's own runner can start no engine, so the job waits for one that can.
    await postgres.owner.query(`UPDATE runners SET engines = '{}' WHERE org_id = $1`, [
      ticket.orgId,
    ]);
    expect(await waited()).toEqual({ waitedMs: 60_000, waitingFor: { engines: ['sim'] } });
    expect(await shown()).toEqual(new Map([[ticket.ticketId, ['sim']]]));

    await aPairedRunner(postgres.owner, ids, { orgId: ticket.orgId, approvedBy: ticket.userId });
    expect(await waited()).toEqual({ waitedMs: 60_000, waitingFor: { engines: null } });
    expect(await shown()).toEqual(new Map([[ticket.ticketId, null]]));

    // The next attempt's wait is added to the first's.
    parsed(await ticket.start(runId, 'build'));
    clock.advanceMs(30_000);
    expect(await waited()).toMatchObject({ waitedMs: 90_000 });
  });

  it('starts a ticket only once its blockers are done', async () => {
    const ticket = await aReadyTicket();
    const blockerId = await insertTicket(ticket.orgId, ticket.projectId);
    await postgres.owner.query(
      `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
       VALUES ($1, $2, $3, $4, now())`,
      [ticket.orgId, ticket.projectId, ticket.ticketId, blockerId],
    );
    expect(await ticket.enter(ready, 'build')).toMatchObject({
      error: { code: 'BlockersNotDone', blockerIds: [blockerId] },
    });
    const move = (from: TicketPosition) =>
      ticket.inOrg((deps) =>
        finishTicket(deps, { ...ticket.at, ticketId: blockerId, from, approvedBy: ticket.userId }),
      );
    const started = parsed(
      await ticket.inOrg((deps) =>
        enterStage(deps, {
          ...{ ...ticket.at, ticketId: blockerId, from: ready },
          ...{ role: 'human', sentBack: false },
        }),
      ),
    );
    parsed(await move(started));
    expect(parsed(await ticket.enter(ready, 'build')).status).toBe('InProgress');
  });

  it('makes one move of two deliveries of the same step at once', async () => {
    const ticket = await aReadyTicket();
    const [one, two] = await Promise.all([
      ticket.enter(ready, 'build'),
      ticket.enter(ready, 'build'),
    ]);
    expect(parsed(one)).toEqual(parsed(two));
    expect((await ticket.events()).map((event) => event.type)).toEqual(['ticket.started']);
  });

  it('keeps another organization’s ticket out of reach', async () => {
    const [mine, other] = [await aReadyTicket(), await aReadyTicket()];
    const at = { ...mine.at, from: ready, role: 'build', sentBack: false } as const;
    expect(await other.inOrg((deps) => enterStage(deps, at))).toMatchObject({
      error: { code: 'TicketNotFound' },
    });
    expect(await mine.row()).toMatchObject({ status: 'Ready' });
  });
});
