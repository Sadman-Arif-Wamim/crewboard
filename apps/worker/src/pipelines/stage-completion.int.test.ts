// P1-33 end to end: a runner's fenced completion moves the ticket's workflow on. A database of this
// file's own, started with Testcontainers, and the Compose stack's Temporal server, with a task
// queue of its own. The workflow, activities, use cases and the outbox dispatcher are the worker's;
// the runner is the test, claiming and completing jobs through the use cases its routes call.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { claimNextJob, completeJob, type ClaimedJob } from '@crewboard/app';
import { createInMemoryRunBranches } from '@crewboard/app/testing';
import {
  createEventStore,
  deliverOutboxBatch,
  outboxBacklog,
  stageJobStoreIn,
  withOrgTransaction,
} from '@crewboard/db';
import {
  anOrganization,
  aUser,
  checkConsumerIdempotent,
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '@crewboard/db/testing';
import {
  defaultRunnerEngines,
  eventCatalogue,
  parseLeaseDuration,
  type LeasedStageJob,
} from '@crewboard/domain';
import { ProjectId, RunnerId, TicketId, type Clock, type OrgId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { createUseCaseTracer } from '@crewboard/telemetry';
import { Client, Connection } from '@temporalio/client';
import { bundleWorkflowCode, NativeConnection, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createPipelineActivities,
  pipelineStepsInPostgres,
} from '../activities/pipeline-activities.ts';
import { startOutboxDispatcher } from '../outbox-dispatcher.ts';
import { built, buildStage, commitOf, parsed, reviewStage } from '../test-support/pipeline.ts';
import {
  quietRuntime,
  silentLogger,
  testClientIdentity,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import { approveOpenReview } from '../test-support/reviews.ts';
import { ticketPipeline } from '../workflows/ticket-pipeline.ts';
import { reviewSignaller } from './review-signaller.ts';
import { stageJobCompleter } from './stage-job-completer.ts';

// The Compose stack's Temporal server, which CI starts; set CREWBOARD_TEMPORAL_ADDRESS to use
// another one.
const temporalAddress = process.env['CREWBOARD_TEMPORAL_ADDRESS'] ?? '127.0.0.1:7233';
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const taskQueue = uniqueTaskQueue();
const leaseDurationMs = parsed(parseLeaseDuration(30_000));
const signal = () => AbortSignal.timeout(20_000);

/** Real time plus what a test adds, so a lease runs out without waiting for it. */
let aheadMs = 0;
const clock: Clock = { nowEpochMs: () => systemClock.nowEpochMs() + aheadMs };
const ids = systemIdGenerator;
const tracer = createUseCaseTracer();
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
/** Run branches whose tips the tests set; git itself is the server's concern. */
const branches = createInMemoryRunBranches();

/** No pipeline here has a merge stage. */
const noMerge = () => Promise.reject(new Error('not used'));

let db: TestPostgres;
let client: Client;
let clientConnection: Connection;
let workerConnection: NativeConnection;
let worker: Worker;
let running: Promise<void>;

beforeAll(async () => {
  quietRuntime();
  [db, clientConnection, workerConnection] = await Promise.all([
    startMigratedPostgres(),
    Connection.connect({ address: temporalAddress }),
    NativeConnection.connect({ address: temporalAddress }),
  ]);
  client = new Client({ connection: clientConnection, identity: testClientIdentity });
  const retry = { ...buildStage.retry, initialIntervalSeconds: 1 };
  worker = await Worker.create({
    connection: workerConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle: await bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
    activities: createPipelineActivities({
      readPipeline: () =>
        Promise.resolve({
          kind: 'ready',
          baseCommit: commitOf(0xba5e),
          stages: [{ ...buildStage, retry }, reviewStage],
        }),
      random: systemRandom,
      steps: pipelineStepsInPostgres({
        ...{ pool: db.app, eventStore, clock, ids, tracer },
        main: { merge: noMerge, findMerge: noMerge },
      }),
    }),
  });
  running = worker.run();
}, startupTimeoutMs);

afterAll(async () => {
  worker.shutdown();
  await running;
  await Promise.all([clientConnection.close(), workerConnection.close()]);
  await db.stop();
}, 60_000);

/** A ready ticket whose pipeline has started, and two paired runners that may claim its jobs. */
async function aStartedTicket() {
  const orgId = await anOrganization(db.owner, ids);
  const userId = await aUser(db.owner, ids);
  const [projectId, ticketId] = [ProjectId.generate(ids), TicketId.generate(ids)];
  await db.owner.query('INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)', [
    ...[projectId, orgId, 'EXAMPLE', 'Example Project'],
  ]);
  await db.owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at, status,
       status_since)
     VALUES ($1, $2, $3, 'Add a greeting', '', 'backend', now(), 'Ready', now())`,
    [ticketId, orgId, projectId],
  );
  const runners = [RunnerId.generate(ids), RunnerId.generate(ids)] as const;
  for (const [index, runnerId] of runners.entries()) {
    await db.owner.query(
      `INSERT INTO runners (id, org_id, name, credential_hash, approved_by, paired_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, now(), now())`,
      [
        ...[runnerId, orgId, `runner-${String(index)}`],
        ...[createHash('sha256').update(runnerId).digest(), userId],
      ],
    );
  }
  const handle = await client.workflow.start(ticketPipeline, {
    taskQueue,
    workflowId: ticketId,
    args: [{ orgId, projectId, ticketId, traceId }],
  });
  const status = async () =>
    (
      await db.owner.query<{ status: string }>('SELECT status FROM tickets WHERE id = $1', [
        ticketId,
      ])
    ).rows[0]?.status;
  /** How many attempts at the stage Temporal has recorded as completed. */
  const completions = async () =>
    ((await handle.fetchHistory()).events ?? []).filter(
      (event) =>
        event.activityTaskCompletedEventAttributes &&
        // The prepare and enter steps complete too, before any job exists.
        Number(event.eventId) > firstStageEvent,
    ).length;
  let firstStageEvent = Number.MAX_SAFE_INTEGER;
  /** Marks everything recorded so far as before the stage's end. */
  const stageBegan = async () => {
    firstStageEvent = Number((await handle.fetchHistory()).events?.at(-1)?.eventId ?? 0);
  };
  return { orgId, projectId, userId, ticketId, runners, handle, status, completions, stageBegan };
}

function asRunner<T>(
  orgId: OrgId,
  work: (
    deps: Parameters<typeof claimNextJob>[0] & Parameters<typeof completeJob>[0],
  ) => Promise<T>,
): Promise<T> {
  return withOrgTransaction(
    db.app,
    orgId,
    (transaction) =>
      work({
        ...{ clock, ids, tracer, leaseDurationMs, branches: branches.branches },
        store: stageJobStoreIn(transaction, eventStore),
      }),
    { signal: signal() },
  );
}

const claimOnce = (orgId: OrgId, runnerId: RunnerId): Promise<ClaimedJob> =>
  asRunner(orgId, (deps) =>
    claimNextJob(deps, { runnerId, engines: defaultRunnerEngines, traceId }),
  );

/** Polls for a job as a runner does, until the pipeline has queued one. */
async function claim(orgId: OrgId, runnerId: RunnerId): Promise<LeasedStageJob> {
  return vi.waitFor(
    async () => {
      const claimed = await claimOnce(orgId, runnerId);
      if (claimed.kind === 'none') {
        throw new Error('No job is queued yet.');
      }
      return claimed.job;
    },
    { timeout: 20_000, interval: 100 },
  );
}

/** The runner pushes its work and reports it, with the lease it claimed the job under. */
function complete(job: LeasedStageJob, commit = commitOf(1)) {
  branches.setTip(job.id, commit);
  const { holder, fencingToken } = job.lease;
  return asRunner(job.orgId, (deps) =>
    completeJob(
      deps,
      { jobId: job.id, claim: { holder, fencingToken }, result: built(commit), traceId },
      signal(),
    ),
  );
}

/** Runs the worker's dispatcher loop with the real consumer until `scenario` settles. */
async function whileDispatching<T>(scenario: () => Promise<T>): Promise<T> {
  const errors: Record<string, unknown>[] = [];
  const dispatcher = startOutboxDispatcher(
    {
      backlog: (options) => outboxBacklog(db.app, options),
      deliverBatch: (orgId, batchSignal) =>
        deliverOutboxBatch(
          {
            pool: db.app,
            catalogue: eventCatalogue,
            consumers: [stageJobCompleter({ client }), reviewSignaller({ client })],
          },
          orgId,
          batchSignal,
        ),
      clock: systemClock,
      random: systemRandom,
      sleep: (durationMs, sleepSignal) => sleep(durationMs, undefined, { signal: sleepSignal }),
      log: { warn: () => undefined, error: (details) => errors.push(details) },
    },
    { pollIntervalMs: 100, drainTimeoutMs: 5_000, initialRetryDelayMs: 100 },
  );
  try {
    return await scenario();
  } finally {
    await dispatcher.stop();
    expect(errors, 'the dispatcher delivered without errors').toEqual([]);
  }
}

const eventually = (check: () => Promise<void>) =>
  vi.waitFor(check, { timeout: 20_000, interval: 100 });

describe('completing an agent stage', () => {
  it('moves the workflow on, though everything stopped right after the completion committed', async () => {
    const ticket = await aStartedTicket();
    const job = await claim(ticket.orgId, ticket.runners[0]);
    await ticket.stageBegan();

    // Nothing delivers the outbox here, as after a crash between the commit and Temporal.
    expect(await complete(job)).toMatchObject({ ok: true });
    expect(await ticket.status()).toBe('InProgress');
    expect(await ticket.completions()).toBe(0);

    const outcome = await whileDispatching(async () => {
      await eventually(async () => {
        expect(await ticket.status()).toBe('InReview');
      });
      // The person approves through the server's use case; only the outbox tells the workflow.
      await approveOpenReview({ pool: db.app, eventStore, clock, tracer }, ticket, commitOf(1));
      return ticket.handle.result();
    });

    expect(outcome).toEqual({ kind: 'done' });
    expect(await ticket.status()).toBe('Done');
  }, 60_000);

  it('completes the activity once, however often the completion is delivered', async () => {
    const ticket = await aStartedTicket();
    const job = await claim(ticket.orgId, ticket.runners[0]);
    await ticket.stageBegan();
    expect(await complete(job)).toMatchObject({ ok: true });
    const events = await withOrgTransaction(
      db.app,
      ticket.orgId,
      (transaction) => eventStore.readEvents(transaction, { afterSeq: 0 }),
      { signal: signal() },
    );
    const event = events.find((candidate) => candidate.type === 'stage_job.completed');
    if (event === undefined) {
      throw new Error('The job has no stage_job.completed event.');
    }

    await checkConsumerIdempotent({
      pool: db.app,
      orgId: ticket.orgId,
      consumer: stageJobCompleter({ client }),
      event,
      // The stage's completion, the review step's and the review's opening, and never a second
      // one for the stage.
      observe: async () => {
        await eventually(async () => {
          expect(await ticket.status()).toBe('InReview');
          expect(await ticket.completions()).toBe(3);
        });
        return ticket.completions();
      },
    });
    await ticket.handle.terminate('test finished');
  }, 60_000);

  it('retries after a missed renewal with a higher token, and refuses the late completion', async () => {
    const ticket = await aStartedTicket();
    const [alice, bob] = ticket.runners;
    const lost = await claim(ticket.orgId, alice);

    await whileDispatching(async () => {
      // Alice stops renewing. The next claim finds her lease run out and abandons the job.
      aheadMs += leaseDurationMs;
      const retried = await claim(ticket.orgId, bob);
      expect(retried.id).not.toBe(lost.id);
      expect(retried).toMatchObject({ runId: lost.runId, stage: 'build', attempt: 2 });
      expect(retried.lease.fencingToken).toBeGreaterThan(lost.lease.fencingToken);

      expect(await complete(lost, commitOf(9))).toMatchObject({
        ok: false,
        error: { code: 'StaleLease' },
      });
      expect(await ticket.status()).toBe('InProgress');

      expect(await complete(retried, commitOf(2))).toMatchObject({ ok: true });
      await eventually(async () => {
        expect(await ticket.status()).toBe('InReview');
      });
    });
    await ticket.handle.terminate('test finished');
  }, 60_000);
});
