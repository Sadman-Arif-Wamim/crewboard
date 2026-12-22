// ADR 0037 end to end: a submitted brief starts its planning workflow, which queues a planner's job;
// the planner proposes a plan, a person approves it, and the pipeline starter then starts exactly
// the plan's tickets that wait for nothing. A database of this file's own, started with
// Testcontainers, and the Compose stack's Temporal server, with a task queue of its own. The runner
// and its agent are the test: it claims jobs and calls the use cases their routes call.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  approveBriefPlan,
  claimNextJob,
  completeJob,
  proposeAgentPlan,
  submitPlanBrief,
} from '@crewboard/app';
import { createInMemoryRunBranches } from '@crewboard/app/testing';
import {
  briefStoreIn,
  createEventStore,
  deliverOutboxBatch,
  outboxBacklog,
  stageJobStoreIn,
  toolCallLogIn,
  withOrgTransaction,
  type OrgTransaction,
} from '@crewboard/db';
import {
  anOrganization,
  aPairedRunner,
  aReadyProject,
  aUser,
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '@crewboard/db/testing';
import {
  defaultRunnerEngines,
  capabilityFor,
  eventCatalogue,
  parseCapabilityLifetime,
  parseLeaseDuration,
  ticketIdOf,
  type LeasedStageJob,
  type StageJobResult,
} from '@crewboard/domain';
import type { BriefId, ProjectId, TicketId } from '@crewboard/kernel';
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
import {
  createPlannerActivities,
  plannerStepsInPostgres,
} from '../activities/planner-activities.ts';
import { startOutboxDispatcher } from '../outbox-dispatcher.ts';
import { buildStage, parsed } from '../test-support/pipeline.ts';
import { aRepository, type TestRepository } from '../test-support/repository.ts';
import {
  quietRuntime,
  silentLogger,
  testClientIdentity,
  testWorkerIdentity,
  uniqueTaskQueue,
  workflowsPath,
} from '../test-support/temporal.ts';
import type { PlanBriefResult } from '../workflows/plan-brief.ts';
import { pipelineStarter } from './pipeline-starter.ts';
import { plannerStarter } from './planner-starter.ts';
import { readMainCommit, readPipeline } from './read-pipeline.ts';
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
    activities: {
      ...createPlannerActivities({
        readMain: (request, stop) => readMainCommit(repositoryOf(request.projectId), request, stop),
        steps: plannerStepsInPostgres({ pool: db.app, eventStore, clock, ids, tracer }),
      }),
      ...createPipelineActivities({
        // One build stage is enough to see which tickets started.
        readPipeline: async (request, stop) => {
          const pipeline = await readPipeline(repositoryOf(request.projectId), request, stop);
          return pipeline.kind === 'invalid' ? pipeline : { ...pipeline, stages: [buildStage] };
        },
        random: systemRandom,
        steps: pipelineStepsInPostgres({
          ...{ pool: db.app, eventStore, clock, ids, tracer },
          main: {
            merge: () => Promise.reject(new Error('Nothing is merged here.')),
            findMerge: () => Promise.resolve(undefined),
          },
        }),
      }),
    },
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

const aPlan = {
  tickets: [
    { key: 'schema', title: 'Add the schema', lane: 'backend' },
    { key: 'api', title: 'Serve the API', lane: 'backend', blocked_by: ['schema'] },
    { key: 'docs', title: 'Document it', lane: 'docs' },
  ],
};

/** A project with a real repository, a paired runner and a member who writes briefs. */
async function aProject() {
  const orgId = await anOrganization(db.owner, ids);
  const userId = await aUser(db.owner, ids);
  const projectId = await aReadyProject(db.owner, ids, orgId);
  repositories.set(projectId, await aRepository({ orgId, projectId }));
  const runnerId = await aPairedRunner(db.owner, ids, { orgId, approvedBy: userId });
  const inOrg = <T>(work: (transaction: OrgTransaction) => Promise<T>) =>
    withOrgTransaction(db.app, orgId, work, { signal: signal() });
  const briefDeps = (transaction: OrgTransaction) => ({
    ...{ clock, ids, tracer },
    store: briefStoreIn(transaction, eventStore),
  });
  const jobStore = (transaction: OrgTransaction) => ({
    ...{ clock, ids, tracer, leaseDurationMs, branches: branches.branches },
    store: stageJobStoreIn(transaction, eventStore),
  });

  /** Submits a brief as a person does through the server's route. */
  const submit = async () =>
    parsed(
      await inOrg((transaction) =>
        submitPlanBrief(briefDeps(transaction), {
          ...{ projectId, submittedBy: userId, title: 'A notes page' },
          ...{ text: 'People keep notes on a page of their own.', traceId },
        }),
      ),
    ).brief.id;
  /** The next job queued, claimed as a runner polls for it. */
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
  /** The planner's agent proposes `plan` through the use case its tool calls. */
  const propose = async (job: LeasedStageJob, plan: unknown) => {
    const capability = capabilityFor(job, clock, {
      lifetimeMs: parsed(parseCapabilityLifetime(600_000)),
    });
    return parsed(
      await inOrg((transaction) =>
        proposeAgentPlan(
          {
            ...{ clock, ids, tracer },
            store: stageJobStoreIn(transaction, eventStore),
            log: toolCallLogIn(transaction, eventStore),
            briefs: briefStoreIn(transaction, eventStore),
          },
          { capability, traceId, plan },
          signal(),
        ),
      ),
    );
  };
  const complete = async (job: LeasedStageJob, result: StageJobResult) => {
    const { holder, fencingToken } = job.lease;
    const completed = await inOrg((transaction) =>
      completeJob(
        jobStore(transaction),
        { jobId: job.id, claim: { holder, fencingToken }, result, traceId },
        signal(),
      ),
    );
    expect(completed).toMatchObject({ ok: true });
  };
  const approve = async (
    briefId: BriefId,
    proposalId: Parameters<typeof approveBriefPlan>[1]['proposalId'],
  ) =>
    parsed(
      await inOrg((transaction) =>
        approveBriefPlan(briefDeps(transaction), {
          ...{ projectId, briefId, proposalId, decidedBy: userId, traceId },
        }),
      ),
    );
  const briefStatus = async (briefId: BriefId) =>
    (await db.owner.query<{ status: string }>('SELECT status FROM briefs WHERE id = $1', [briefId]))
      .rows[0]?.status;
  const ticketStatus = async (ticketId: TicketId) =>
    (
      await db.owner.query<{ status: string }>('SELECT status FROM tickets WHERE id = $1', [
        ticketId,
      ])
    ).rows[0]?.status;
  return {
    ...{ orgId, projectId, repository: repositoryOf(projectId) },
    ...{ submit, claim, propose, complete, approve, briefStatus, ticketStatus },
  };
}

/** Runs the worker's dispatcher loop with its consumers until `scenario` settles. */
async function whileDispatching(scenario: () => Promise<void>): Promise<void> {
  const errors: Record<string, unknown>[] = [];
  const consumers = [
    stageJobCompleter({ client }),
    pipelineStarter({ client, taskQueue, tracer }),
    plannerStarter({ client, taskQueue }),
  ];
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

const planningOf = (briefId: BriefId) => client.workflow.getHandle(`brief-${briefId}`);

describe('planning a brief', () => {
  it('takes a brief to a plan, and starts the approved tickets that wait for nothing', async () => {
    const project = await aProject();

    await whileDispatching(async () => {
      const briefId = await project.submit();
      const plannerJob = await project.claim();
      expect(plannerJob).toMatchObject({
        subject: { kind: 'brief', briefId },
        stage: 'plan',
        baseCommit: await project.repository.run('rev-parse', 'main'),
      });

      const { proposalId } = await project.propose(plannerJob, aPlan);
      await project.complete(plannerJob, {
        outcome: 'succeeded',
        change: null,
        test: { status: 'not_configured' },
      });
      expect(await planningOf(briefId).result()).toEqual({
        kind: 'planned',
      } satisfies PlanBriefResult);

      const approved = await project.approve(briefId, proposalId);
      const [schema, api, docs] = approved.ticketIds;
      if (schema === undefined || api === undefined || docs === undefined) {
        throw new Error('Expected three tickets.');
      }
      const started = [await project.claim(), await project.claim()].map(ticketIdOf);
      expect(started.toSorted()).toEqual([schema, docs].toSorted());
      // The API waits for the schema: Ready, with no pipeline yet.
      expect(await project.ticketStatus(api)).toBe('Ready');
      await expect(client.workflow.getHandle(api).describe()).rejects.toBeInstanceOf(
        WorkflowNotFoundError,
      );
      for (const ticketId of [schema, docs]) {
        await client.workflow.getHandle(ticketId).terminate('test finished');
      }
    });
  }, 120_000);

  it('records that planning failed when the planner fails for good', async () => {
    const project = await aProject();

    await whileDispatching(async () => {
      const briefId = await project.submit();
      const plannerJob = await project.claim();
      // A failure another attempt would only repeat ends the planning at once.
      await project.complete(plannerJob, {
        outcome: 'failed',
        reason: 'invalid_job',
        message: 'The server sent a job whose IDs do not parse.',
        change: null,
        test: null,
      });

      expect(await planningOf(briefId).result()).toEqual({
        kind: 'failed',
        status: 'planning_failed',
      } satisfies PlanBriefResult);
      expect(await project.briefStatus(briefId)).toBe('planning_failed');
    });
  }, 120_000);
});
