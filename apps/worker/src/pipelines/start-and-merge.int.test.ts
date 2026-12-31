// P1-34 and P1-35 end to end: tickets start when they become ready, and their approved work is merged
// into a real repository. A database of this file's own, started with Testcontainers, and the Compose
// stack's Temporal server, with a task queue of its own. The runner is the test: it claims jobs,
// commits to the project's repository and completes them through the use cases its routes call.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { claimNextJob, completeJob, createTicket, markTicketReady } from '@crewboard/app';
import { createInMemoryRunBranches } from '@crewboard/app/testing';
import {
  createEventStore,
  deliverOutboxBatch,
  draftStoreIn,
  outboxBacklog,
  stageJobStoreIn,
  ticketStoreIn,
  withOrgTransaction,
  type OrgTransaction,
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
  ticketIdOf,
  type LeasedStageJob,
} from '@crewboard/domain';
import { ProjectId, RunnerId, TicketId } from '@crewboard/kernel';
import {
  systemClock as clock,
  systemIdGenerator as ids,
  systemRandom,
} from '@crewboard/kernel/system';
import { createUseCaseTracer } from '@crewboard/telemetry';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import { bundleWorkflowCode, NativeConnection, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createPipelineActivities,
  pipelineStepsInPostgres,
} from '../activities/pipeline-activities.ts';
import { startOutboxDispatcher } from '../outbox-dispatcher.ts';
import { projectMain } from '../repositories/merge-commit.ts';
import { built, buildStage, mergeStage, parsed, reviewStage } from '../test-support/pipeline.ts';
import { aRepository, commitIdOf, type TestRepository } from '../test-support/repository.ts';
import {
  quietRuntime,
  silentLogger,
  testClientIdentity,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import { approveOpenReview } from '../test-support/reviews.ts';
import { pipelineStarter } from './pipeline-starter.ts';
import { reviewSignaller } from './review-signaller.ts';
import { readPipeline } from './read-pipeline.ts';
import { stageJobCompleter } from './stage-job-completer.ts';

// The Compose stack's Temporal server, which CI starts; set CREWBOARD_TEMPORAL_ADDRESS to use
// another one.
const temporalAddress = process.env['CREWBOARD_TEMPORAL_ADDRESS'] ?? '127.0.0.1:7233';
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const taskQueue = uniqueTaskQueue();
const leaseDurationMs = parsed(parseLeaseDuration(60_000));
const signal = () => AbortSignal.timeout(20_000);
const tracer = createUseCaseTracer();
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const branches = createInMemoryRunBranches();
const repositories = new Map<ProjectId, TestRepository>();

function repositoryOf(projectId: ProjectId): TestRepository {
  const repository = repositories.get(projectId);
  if (repository === undefined) {
    throw new Error('The project has no repository.');
  }
  return repository;
}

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
  worker = await Worker.create({
    connection: workerConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle: await bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
    activities: createPipelineActivities({
      // The real base commit, with fewer stages than the default pipeline.
      readPipeline: async (request, stop) => {
        const pipeline = await readPipeline(repositoryOf(request.projectId), request, stop);
        return pipeline.kind === 'invalid'
          ? pipeline
          : { ...pipeline, stages: [buildStage, reviewStage, mergeStage] };
      },
      random: systemRandom,
      steps: pipelineStepsInPostgres({
        ...{ pool: db.app, eventStore, clock, ids, tracer },
        main: {
          merge: (work, stop: AbortSignal) =>
            projectMain(repositoryOf(work.projectId)).merge(work, stop),
          findMerge: (work, stop: AbortSignal) =>
            projectMain(repositoryOf(work.projectId)).findMerge(work, stop),
        },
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
  await Promise.all([...repositories.values()].map((repository) => repository.remove()));
}, 60_000);

const eventually = <T>(check: () => Promise<T>) =>
  vi.waitFor(check, { timeout: 20_000, interval: 100 });
const starter = () => pipelineStarter({ client, taskQueue, tracer });

/** A project with a real repository, a paired runner and a member who reviews. */
async function aProject() {
  const orgId = await anOrganization(db.owner, ids);
  const userId = await aUser(db.owner, ids);
  const [projectId, runnerId] = [ProjectId.generate(ids), RunnerId.generate(ids)];
  const repository = await aRepository({ orgId, projectId });
  repositories.set(projectId, repository);
  await db.owner.query('INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)', [
    ...[projectId, orgId, 'EXAMPLE', 'Example Project'],
  ]);
  await db.owner.query(
    `INSERT INTO runners (id, org_id, name, credential_hash, approved_by, paired_at, last_seen_at)
     VALUES ($1, $2, 'example-runner', $3, $4, now(), now())`,
    [runnerId, orgId, createHash('sha256').update(runnerId).digest(), userId],
  );
  const inOrg = <T>(work: (transaction: OrgTransaction) => Promise<T>) =>
    withOrgTransaction(db.app, orgId, work, { signal: signal() });

  /** A ready ticket that waits for `blockers`; nothing has announced it yet. */
  const addTicket = async (...blockers: readonly TicketId[]): Promise<TicketId> => {
    const ticketId = TicketId.generate(ids);
    await db.owner.query(
      `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at, status,
         status_since)
       VALUES ($1, $2, $3, 'Add a greeting', '', 'backend', now(), 'Ready', now())`,
      [ticketId, orgId, projectId],
    );
    for (const blocker of blockers) {
      await db.owner.query(
        `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
         VALUES ($1, $2, $3, $4, now())`,
        [orgId, projectId, ticketId, blocker],
      );
    }
    return ticketId;
  };
  /** A ticket a person writes and marks ready themselves, through the server's use cases. */
  const addByHand = async (...blockerIds: readonly TicketId[]): Promise<TicketId> => {
    await db.owner.query(
      `INSERT INTO project_repositories (project_id, org_id, initial_commit, ready_at)
       VALUES ($1, $2, $3, now()) ON CONFLICT DO NOTHING`,
      [projectId, orgId, await repository.run('rev-parse', 'main')],
    );
    const created = parsed(
      await inOrg((transaction) =>
        createTicket(
          { clock, ids, tracer, store: ticketStoreIn(transaction, eventStore) },
          {
            ...{ projectId, createdBy: userId, title: 'Add a greeting', description: '' },
            ...{ lane: 'backend', blockerIds, acceptanceCriteria: ['It greets'], traceId },
          },
        ),
      ),
    );
    const { id: ticketId, revision } = created.ticket;
    parsed(
      await inOrg((transaction) =>
        markTicketReady(
          { clock, ids, tracer, store: draftStoreIn(transaction, eventStore) },
          { projectId, ticketId, expectedRevision: revision, readiedBy: userId, traceId },
        ),
      ),
    );
    return ticketId;
  };
  /** Records that the ticket became ready, as approving its plan will. */
  const announce = (ticketId: TicketId) =>
    inOrg(async (transaction) => {
      parsed(
        await eventStore.append(transaction, {
          ...{ type: 'ticket.marked_ready', version: 1, traceId },
          actor: { kind: 'user', userId },
          payload: { org_id: orgId, project_id: projectId, ticket_id: ticketId },
        }),
      );
    });
  const status = async (ticketId: TicketId) =>
    (
      await db.owner.query<{ status: string }>('SELECT status FROM tickets WHERE id = $1', [
        ticketId,
      ])
    ).rows[0]?.status;
  const statusBecomes = (ticketId: TicketId, expected: string) =>
    eventually(async () => {
      expect(await status(ticketId)).toBe(expected);
    });
  const jobStore = (transaction: OrgTransaction) => ({
    ...{ clock, ids, tracer, leaseDurationMs, branches: branches.branches },
    store: stageJobStoreIn(transaction, eventStore),
  });
  /** The next job the pipeline queues, claimed as a runner polls for it. */
  const claim = (): Promise<LeasedStageJob> =>
    eventually(async () => {
      const claimed = await inOrg((transaction) =>
        claimNextJob(jobStore(transaction), { runnerId, engines: defaultRunnerEngines, traceId }),
      );
      if (claimed.kind === 'none') {
        throw new Error('No job is queued yet.');
      }
      return claimed.job;
    });
  /** Commits `files` on the job's base and completes it; answers the commit once it is in review. */
  const build = async (job: LeasedStageJob, files: Readonly<Record<string, string>>) => {
    const commit = await repository.commit(files, job.baseCommit);
    branches.setTip(job.id, commit);
    const { holder, fencingToken } = job.lease;
    const completed = await inOrg((transaction) =>
      completeJob(
        jobStore(transaction),
        { jobId: job.id, claim: { holder, fencingToken }, result: built(commit), traceId },
        signal(),
      ),
    );
    expect(completed).toMatchObject({ ok: true });
    await statusBecomes(ticketIdOf(job), 'InReview');
    return commit;
  };
  /** A person approves `commit` through the server's use case; the outbox tells the workflow. */
  const approve = (ticketId: TicketId, commit: string) =>
    approveOpenReview(
      { pool: db.app, eventStore, clock, tracer },
      { orgId, projectId, ticketId, userId },
      commitIdOf(commit),
    );
  const mergeOf = async (ticketId: TicketId) =>
    commitIdOf(
      (
        await db.owner.query<{ merge_commit: string }>(
          "SELECT merge_commit FROM ticket_merges WHERE ticket_id = $1 AND outcome = 'merged'",
          [ticketId],
        )
      ).rows[0]?.merge_commit ?? '',
    );
  const notesOf = async (job: LeasedStageJob) =>
    (
      await db.owner.query<{ notes: string | null }>('SELECT notes FROM stage_jobs WHERE id = $1', [
        job.id,
      ])
    ).rows[0]?.notes;
  const mergesOnMain = () =>
    repository.run('rev-list', '--count', '--first-parent', '--merges', 'main');
  return {
    ...{ orgId, repository, inOrg, addTicket, addByHand, announce, status, statusBecomes },
    ...{ claim, build, approve, mergeOf, notesOf, mergesOnMain },
  };
}

/** Runs the worker's dispatcher loop with its pipeline consumers until `scenario` settles. */
async function whileDispatching(scenario: () => Promise<void>): Promise<void> {
  const errors: Record<string, unknown>[] = [];
  const consumers = [stageJobCompleter({ client }), starter(), reviewSignaller({ client })];
  const dispatcher = startOutboxDispatcher(
    {
      backlog: (options) => outboxBacklog(db.app, options),
      deliverBatch: (orgId, stop) =>
        deliverOutboxBatch({ pool: db.app, catalogue: eventCatalogue, consumers }, orgId, stop),
      clock,
      random: systemRandom,
      sleep: (durationMs, stop) => sleep(durationMs, undefined, { signal: stop }),
      log: { warn: () => undefined, error: (details) => errors.push(details) },
    },
    { pollIntervalMs: 100, drainTimeoutMs: 5_000, initialRetryDelayMs: 100 },
  );
  try {
    await scenario();
  } finally {
    await dispatcher.stop();
    expect(errors, 'the dispatcher delivered without errors').toEqual([]);
  }
}

const runOf = async (ticketId: TicketId) =>
  (await client.workflow.getHandle(ticketId).describe()).runId;

describe('starting and merging tickets', () => {
  it('runs a chain of three in order, each from a main that holds the merge before it', async () => {
    const project = await aProject();
    const first = await project.addTicket();
    const second = await project.addTicket(first);
    const third = await project.addTicket(second);

    await whileDispatching(async () => {
      // The last of the chain first, so nothing but its blockers holds a ticket back.
      for (const ticket of [third, second, first]) {
        await project.announce(ticket);
      }
      let merge: string | undefined;
      for (const [index, ticket] of [first, second, third].entries()) {
        const job = await project.claim();
        expect(ticketIdOf(job)).toBe(ticket);
        if (merge !== undefined) {
          // Fails unless the commit the ticket starts from contains the merge before it.
          await project.repository.run('merge-base', '--is-ancestor', merge, job.baseCommit);
        }
        for (const waiting of [first, second, third].slice(index + 1)) {
          expect(await project.status(waiting)).toBe('Ready');
          await expect(runOf(waiting)).rejects.toBeInstanceOf(WorkflowNotFoundError);
        }
        const commit = await project.build(job, { [`${String(index)}.txt`]: 'done\n' });
        await project.approve(ticket, commit);
        await project.statusBecomes(ticket, 'Done');
        merge = await project.mergeOf(ticket);
        expect(await project.repository.run('rev-parse', 'main')).toBe(merge);
      }
    });

    expect(await project.mergesOnMain()).toBe('3');
    expect(await project.repository.run('ls-tree', '--name-only', 'main')).toBe(
      '0.txt\n1.txt\n2.txt',
    );
  }, 120_000);

  it('starts tickets a person wrote as it does planned ones, one after its blocker', async () => {
    const project = await aProject();

    await whileDispatching(async () => {
      const first = await project.addByHand();
      const second = await project.addByHand(first);
      const job = await project.claim();
      expect(ticketIdOf(job)).toBe(first);
      expect(await project.status(second)).toBe('Ready');
      await expect(runOf(second)).rejects.toBeInstanceOf(WorkflowNotFoundError);
      await project.approve(first, await project.build(job, { '0.txt': 'done\n' }));
      await project.statusBecomes(first, 'Done');
      const next = await project.claim();
      expect(ticketIdOf(next)).toBe(second);
      expect(next.baseCommit).toBe(await project.mergeOf(first));
      await client.workflow.getHandle(second).terminate('test finished');
    });
  }, 120_000);

  it('sends a conflict back to build on the current main, then merges the new work', async () => {
    const project = await aProject();
    const [one, two] = [await project.addTicket(), await project.addTicket()];

    await whileDispatching(async () => {
      await project.announce(one);
      const firstJob = await project.claim();
      await project.announce(two);
      const secondJob = await project.claim();
      // Both built on the same main, and both write the same file.
      const firstWork = await project.build(firstJob, { 'a.txt': 'one\n' });
      const secondWork = await project.build(secondJob, { 'a.txt': 'two\n' });
      await project.approve(one, firstWork);
      await project.statusBecomes(one, 'Done');
      const main = await project.mergeOf(one);

      await project.approve(two, secondWork);
      const rebuild = await project.claim();
      expect(ticketIdOf(rebuild)).toBe(two);
      expect(rebuild).toMatchObject({ stage: 'build', baseCommit: main });
      expect(rebuild.runId).not.toBe(secondJob.runId);
      expect(await project.notesOf(rebuild)).toContain('- a.txt');
      expect(await project.repository.run('rev-parse', 'main')).toBe(main);
      expect(await project.status(two)).toBe('InProgress');

      await project.approve(two, await project.build(rebuild, { 'a.txt': 'one and two\n' }));
      await project.statusBecomes(two, 'Done');
    });

    expect(await project.repository.run('show', 'main:a.txt')).toBe('one and two');
    expect(await project.mergesOnMain()).toBe('2');
  }, 120_000);

  it('starts a ticket once, however often its event is delivered', async () => {
    const project = await aProject();
    const ticket = await project.addTicket();
    await project.announce(ticket);
    const [event] = await project.inOrg((transaction) =>
      eventStore.readEvents(transaction, { afterSeq: 0 }),
    );
    if (event === undefined) {
      throw new Error('The ticket has no event.');
    }
    await checkConsumerIdempotent({
      ...{ pool: db.app, orgId: project.orgId, consumer: starter(), event },
      observe: () => runOf(ticket),
    });
    await client.workflow.getHandle(ticket).terminate('test finished');
  }, 60_000);
});
