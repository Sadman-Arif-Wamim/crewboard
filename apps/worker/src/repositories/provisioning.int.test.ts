// P1-09 end to end: creating a project produces its repository. A database of this file's own,
// started with Testcontainers, so no other worker delivers its events; the Compose stack's
// Temporal server, with a task queue of its own. The real dispatcher loop, consumer, workflow,
// activities and git, on a temporary repositories folder.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProject } from '@crewboard/app';
import {
  createEventStore,
  deliverOutboxBatch,
  outboxBacklog,
  projectStoreIn,
  withOrgTransaction,
  type ReadEvent,
} from '@crewboard/db';
import {
  anOrganization,
  aUser,
  checkConsumerIdempotent,
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '@crewboard/db/testing';
import { eventCatalogue } from '@crewboard/domain';
import type { OrgId, ProjectId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { createUseCaseTracer } from '@crewboard/telemetry';
import {
  ActivityFailure,
  ApplicationFailure,
  Client,
  Connection,
  WorkflowFailedError,
  WorkflowNotFoundError,
} from '@temporalio/client';
import { bundleWorkflowCode, NativeConnection, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createRepositoryActivities,
  recordRepositoryInPostgres,
} from '../activities/repository-activities.ts';
import { startOutboxDispatcher } from '../outbox-dispatcher.ts';
import {
  quietRuntime,
  silentLogger,
  testClientIdentity,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import { createGit, repositoryPath, type Git } from '@crewboard/git';
import { createRepository, seedsDir } from './create-repository.ts';
import { repositoryProvisioner, repositoryWorkflowId } from './repository-provisioner.ts';

// The Compose stack's Temporal server, which CI starts; set CREWBOARD_TEMPORAL_ADDRESS to use
// another one.
const temporalAddress = process.env['CREWBOARD_TEMPORAL_ADDRESS'] ?? '127.0.0.1:7233';

const fakeIdentity = 'crewboard <crewboard@crewboard.invalid>';
/** Git's empty tree, which an empty project's first commit holds. */
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = (): AbortSignal => AbortSignal.timeout(20_000);

let db: TestPostgres;
let reposDir: string;
let clientConnection: Connection;
let client: Client;
let workerConnection: NativeConnection;
let worker: Worker;
let running: Promise<void>;

const taskQueue = uniqueTaskQueue();
const git: Git = createGit({ timeoutMs: 30_000, host: process.env });
const eventStore = createEventStore({
  clock: systemClock,
  ids: systemIdGenerator,
  catalogue: eventCatalogue,
});
const tracer = createUseCaseTracer();

beforeAll(async () => {
  quietRuntime();
  [db, reposDir, clientConnection, workerConnection] = await Promise.all([
    startMigratedPostgres(),
    mkdtemp(join(tmpdir(), 'crewboard-provisioning-')),
    Connection.connect({ address: temporalAddress }),
    NativeConnection.connect({ address: temporalAddress }),
  ]);
  client = new Client({ connection: clientConnection, identity: testClientIdentity });
  worker = await Worker.create({
    connection: workerConnection,
    identity: testWorkerIdentity,
    taskQueue,
    workflowBundle: await bundleWorkflowCode({ workflowsPath, logger: silentLogger }),
    activities: createRepositoryActivities({
      createRepository: (request, activitySignal) =>
        createRepository({ git, reposDir, seedsDir }, request, activitySignal),
      recordRepository: recordRepositoryInPostgres({
        pool: db.app,
        eventStore,
        clock: systemClock,
        tracer,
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
  await rm(reposDir, { recursive: true, force: true });
}, 60_000);

const provisioner = () => repositoryProvisioner({ client, taskQueue, eventStore });

/** A new organization with a project created through the use case, as the API creates one. */
async function aProject(
  seed: string | undefined,
): Promise<{ readonly orgId: OrgId; readonly projectId: ProjectId }> {
  const orgId = await anOrganization(db.owner, systemIdGenerator);
  const createdBy = await aUser(db.owner, systemIdGenerator);
  const created = await withOrgTransaction(
    db.app,
    orgId,
    (transaction) =>
      createProject(
        {
          clock: systemClock,
          ids: systemIdGenerator,
          store: projectStoreIn(transaction, eventStore),
          tracer,
        },
        { orgId, createdBy, name: 'Example Project', key: 'EXAMPLE', seed, traceId },
      ),
    { signal: signal() },
  );
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  return { orgId, projectId: created.value.project.id };
}

/** Runs the worker's dispatcher loop with the real consumer until `scenario` settles. */
async function whileDispatching<T>(scenario: () => Promise<T>): Promise<T> {
  const errors: Record<string, unknown>[] = [];
  const dispatcher = startOutboxDispatcher(
    {
      backlog: (options) => outboxBacklog(db.app, options),
      deliverBatch: (orgId, batchSignal) =>
        deliverOutboxBatch(
          { pool: db.app, catalogue: eventCatalogue, consumers: [provisioner()] },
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

/** Waits until the dispatcher has started the project's workflow, then for its outcome. */
async function workflowOutcome(projectId: ProjectId): Promise<unknown> {
  const handle = client.workflow.getHandle(repositoryWorkflowId(projectId));
  await vi.waitFor(() => handle.describe(), { timeout: 20_000, interval: 100 });
  return handle.result().catch((error: unknown) => error);
}

async function runGit(gitDir: string, ...args: string[]): Promise<string> {
  return (await git.run([`--git-dir=${gitDir}`, ...args], { signal: signal() })).trim();
}

async function storedEvents(orgId: OrgId) {
  const result = await db.owner.query<{ type: string; payload: unknown }>(
    'SELECT type, payload FROM events WHERE org_id = $1 ORDER BY seq',
    [orgId],
  );
  return result.rows;
}

async function undelivered(orgId: OrgId): Promise<number> {
  const result = await db.owner.query<{ count: string }>(
    'SELECT count(*) AS count FROM outbox WHERE org_id = $1 AND delivered_at IS NULL',
    [orgId],
  );
  return Number(result.rows[0]?.count);
}

/** The project's `project.created`, read back as the outbox would hand it over. */
async function projectCreatedEvent(orgId: OrgId): Promise<ReadEvent> {
  const events = await withOrgTransaction(
    db.app,
    orgId,
    (transaction) => eventStore.readEvents(transaction, { afterSeq: 0 }),
    { signal: signal() },
  );
  const event = events.find((candidate) => candidate.type === 'project.created');
  if (event === undefined) {
    throw new Error('The project has no project.created event.');
  }
  return event;
}

describe('provisioning a project’s repository', () => {
  it('creates an empty project’s repository with one commit on main, and records it', async () => {
    const { orgId, projectId } = await aProject(undefined);

    const outcome = await whileDispatching(async () => {
      const result = await workflowOutcome(projectId);
      // The dispatcher also delivers repository.ready, which the consumer ignores.
      await vi.waitFor(
        async () => {
          expect(await undelivered(orgId)).toBe(0);
        },
        { timeout: 10_000, interval: 100 },
      );
      return result;
    });

    const gitDir = repositoryPath(reposDir, orgId, projectId);
    const main = await runGit(gitDir, 'rev-parse', 'refs/heads/main');
    expect(outcome).toEqual({ initialCommit: main });
    expect(await runGit(gitDir, 'rev-list', '--count', 'refs/heads/main')).toBe('1');
    expect(await runGit(gitDir, 'log', '-1', '--format=%an <%ae>%n%cn <%ce>', main)).toBe(
      `${fakeIdentity}\n${fakeIdentity}`,
    );
    expect(await runGit(gitDir, 'rev-parse', `${main}^{tree}`)).toBe(emptyTree);
    expect(await storedEvents(orgId)).toEqual([
      expect.objectContaining({ type: 'project.created' }),
      {
        type: 'repository.ready',
        payload: { org_id: orgId, project_id: projectId, initial_commit: main },
      },
    ]);
  }, 60_000);

  it('starts a seeded project from the seed’s files', async () => {
    const { orgId, projectId } = await aProject('node-starter');

    const outcome = await whileDispatching(() => workflowOutcome(projectId));

    const gitDir = repositoryPath(reposDir, orgId, projectId);
    const main = await runGit(gitDir, 'rev-parse', 'refs/heads/main');
    expect(outcome).toEqual({ initialCommit: main });
    expect(await runGit(gitDir, 'rev-list', '--count', 'refs/heads/main')).toBe('1');
    expect((await runGit(gitDir, 'ls-tree', '-r', '--name-only', main)).split('\n')).toEqual(
      expect.arrayContaining(['package.json', 'src/greeting.js', 'test/greeting.test.js']),
    );
    expect(await runGit(gitDir, 'log', '-1', '--format=%s', main)).toBe(
      'Start the project from the node-starter seed',
    );
  }, 60_000);

  it('fails the workflow once when main holds other work, and never starts it again', async () => {
    const { orgId, projectId } = await aProject(undefined);
    // Something other than crewboard made the repository first.
    const gitDir = repositoryPath(reposDir, orgId, projectId);
    await mkdir(dirname(gitDir), { recursive: true });
    await git.run(['init', '--bare', '--quiet', '--initial-branch=main', gitDir], {
      signal: signal(),
    });
    const scratch = await mkdtemp(join(tmpdir(), 'crewboard-conflict-'));
    try {
      const tree = (
        await git.run([`--git-dir=${gitDir}`, 'write-tree'], {
          env: { GIT_INDEX_FILE: join(scratch, 'index') },
          signal: signal(),
        })
      ).trim();
      const unrelated = (
        await git.run([`--git-dir=${gitDir}`, 'commit-tree', tree, '-m', 'Example other work'], {
          signal: signal(),
        })
      ).trim();
      await runGit(gitDir, 'update-ref', 'refs/heads/main', unrelated);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    const before = await runGit(gitDir, 'rev-parse', 'refs/heads/main');

    const outcome = await whileDispatching(() => workflowOutcome(projectId));

    expect(outcome).toBeInstanceOf(WorkflowFailedError);
    const activityFailure = (outcome as WorkflowFailedError).cause;
    expect(activityFailure).toBeInstanceOf(ActivityFailure);
    expect(activityFailure?.cause).toBeInstanceOf(ApplicationFailure);
    expect(activityFailure?.cause).toMatchObject({
      type: 'RepositoryConflict',
      nonRetryable: true,
    });
    const handle = client.workflow.getHandle(repositoryWorkflowId(projectId));
    const attempts = ((await handle.fetchHistory()).events ?? []).flatMap((event) =>
      event.activityTaskStartedEventAttributes ? [event.activityTaskStartedEventAttributes] : [],
    );
    expect(attempts.map((attempt) => attempt.attempt)).toEqual([1]);
    expect(await runGit(gitDir, 'rev-parse', 'refs/heads/main')).toBe(before);
    expect((await storedEvents(orgId)).map((event) => event.type)).toEqual(['project.created']);

    // A redelivery is refused by the reuse policy: the failed run stays the only one.
    const failedRun = (await handle.describe()).runId;
    const event = await projectCreatedEvent(orgId);
    await withOrgTransaction(
      db.app,
      orgId,
      (transaction) => provisioner().consume(transaction, event, signal()),
      { signal: signal() },
    );
    const latest = await handle.describe();
    expect(latest.runId).toBe(failedRun);
    expect(latest.status.name).toBe('FAILED');
  }, 60_000);

  it('starts one workflow however often project.created is delivered', async () => {
    const { orgId, projectId } = await aProject(undefined);
    const event = await projectCreatedEvent(orgId);
    const handle = client.workflow.getHandle(repositoryWorkflowId(projectId));

    await checkConsumerIdempotent({
      pool: db.app,
      orgId,
      consumer: provisioner(),
      event,
      observe: async () => {
        const described = await handle.describe();
        return { runId: described.runId, taskQueue: described.taskQueue };
      },
    });
    expect(await handle.result()).toEqual({
      initialCommit: await runGit(
        repositoryPath(reposDir, orgId, projectId),
        'rev-parse',
        'refs/heads/main',
      ),
    });
  }, 60_000);

  it('ignores events other than project.created', async () => {
    const { orgId, projectId } = await aProject(undefined);
    const event = await projectCreatedEvent(orgId);
    await withOrgTransaction(
      db.app,
      orgId,
      (transaction) =>
        provisioner().consume(transaction, { ...event, type: 'repository.ready' }, signal()),
      { signal: signal() },
    );
    await expect(
      client.workflow.getHandle(repositoryWorkflowId(projectId)).describe(),
    ).rejects.toBeInstanceOf(WorkflowNotFoundError);
  }, 30_000);
});
