// The worker's composition root: connects to Postgres and Temporal, wires the activities to their
// real dependencies, and shuts down gracefully on SIGTERM or SIGINT. main.ts loads it once
// telemetry is running.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  checkDatabaseRole,
  deleteOldRunProgress,
  createEventStore,
  createListenConnection,
  createPool,
  createProjectSummaryStore,
  deliverOutboxBatch,
  outboxBacklog,
  outboxLagSeconds,
  runningImportIds,
  staleProjectSummaries,
  startOutboxNotifications,
  waitForSafeDatabaseRole,
  type OutboxConsumer,
  type RunningNotifications,
} from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import { assertNever } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import {
  createUseCaseTracer,
  currentTraceCarrier,
  inRemoteTrace,
  registerGauge,
  type Telemetry,
} from '@crewboard/telemetry';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Runtime, Worker } from '@temporalio/worker';
import { createImportActivities, importStepsInPostgres } from './activities/import-activities.ts';
import {
  createPipelineActivities,
  pipelineStepsInPostgres,
} from './activities/pipeline-activities.ts';
import {
  createPlannerActivities,
  plannerStepsInPostgres,
} from './activities/planner-activities.ts';
import {
  createRepositoryActivities,
  recordRepositoryInPostgres,
} from './activities/repository-activities.ts';
import { createSummaryActivities } from './activities/summary-activities.ts';
import type { WorkerConfig } from './config.ts';
import { startHealthServer, type HealthServer } from './health.ts';
import { createLimiter } from './limiter.ts';
import { coreLogLevel, createLogger, toTemporalLogger } from './logger.ts';
import { startOutboxDispatcher, type RunningDispatcher } from './outbox-dispatcher.ts';
import { startPeriodic } from './periodic.ts';
import { startProgressRetention } from './progress-retention.ts';
import { outboxLagReader } from './outbox-lag.ts';
import { reviewSignaller } from './pipelines/review-signaller.ts';
import { pipelineStarter } from './pipelines/pipeline-starter.ts';
import { plannerStarter } from './pipelines/planner-starter.ts';
import { readMainCommit, readPipeline } from './pipelines/read-pipeline.ts';
import { stageJobCompleter } from './pipelines/stage-job-completer.ts';
import { shutDown, type ShutdownOutcome } from './shutdown.ts';
import { internet } from './repositories/clone-address.ts';
import { canPinAddress } from './repositories/clone-from-url.ts';
import { createRepository, seedsDir } from './repositories/create-repository.ts';
import {
  discardImportFiles,
  placeImport,
  prepareImport,
  removeUnrecordedRepository,
  type ImportTarget,
} from './repositories/import-repository.ts';
import { importStarter } from './repositories/import-starter.ts';
import { sweepImportFiles } from './repositories/import-sweep.ts';
import { projectMain } from './repositories/merge-commit.ts';
import { createGit } from '@crewboard/git';
import { checkRepositoriesDir } from './repositories/repos-dir.ts';
import { readSummary } from './repositories/read-summary.ts';
import { repositoryProvisioner } from './repositories/repository-provisioner.ts';
import { requestSummary, summaryStarter, sweepSummaries } from './repositories/summary-starter.ts';
import { tracingClientInterceptors, workerTracing } from './tracing.ts';
import { workflowSource } from './workflow-source.ts';

/** Time beyond the activities' grace period for the worker to wind down and the connection to close. */
const closeMarginMs = 5_000;

/** How many imports one worker prepares at once: each may use a core and disk for minutes. */
const maxConcurrentImports = 2;

/** How many summaries one worker makes at once. */
const maxConcurrentSummaries = 2;
/** For each git command of a summary: listing the largest repository allowed can take a while. */
const summaryGitTimeoutMs = 120_000;

const hourMs = 60 * 60 * 1_000;

export async function startWorker(config: WorkerConfig, telemetry: Telemetry): Promise<void> {
  const {
    temporalAddress,
    temporalNamespace,
    taskQueue,
    workflowBundlePath,
    logLevel,
    shutdownTimeoutMs,
    health,
    databaseUrl,
    databaseStartupTimeoutMs,
    outbox,
    progressRetentionDays,
    repositories,
    imports,
  } = config;

  const logger = createLogger({ level: logLevel });

  // The worker handles signals itself, below, so shutdown runs in the standards' order and is
  // logged once; Temporal's own handlers would stop the worker without either.
  Runtime.install({
    logger: toTemporalLogger(logger),
    shutdownSignals: [],
    telemetryOptions: {
      logging: { filter: { core: coreLogLevel(logLevel), other: 'ERROR' }, forward: {} },
    },
  });

  // The health check starts first, before anything holds a Temporal connection, so a port that is
  // already taken stops the process with nothing else to unwind. Closing a connection that a
  // Worker still uses throws IllegalStateError. Until the Worker exists, it reports INITIALIZED,
  // a 503; it reports 200 once run() below moves the Worker to RUNNING.
  const created: { worker?: Worker } = {};
  let healthServer: HealthServer;
  try {
    healthServer = await startHealthServer({
      ...health,
      workerState: () => created.worker?.getState() ?? 'INITIALIZED',
      metrics: () => telemetry.metricsText(),
      onMetricsError: (error) => {
        logger.error({ err: error }, 'could not read the metrics for a scrape');
      },
    });
  } catch (error) {
    logger.fatal(
      { err: error, health_host: health.host, health_port: health.port },
      'could not start the health check',
    );
    process.exit(1);
  }

  const pool = createPool({
    connectionString: databaseUrl,
    applicationName: 'crewboard-worker',
    maxConnections: 5,
    onIdleConnectionError: (error) => {
      logger.error({ err: error }, 'an idle database connection failed');
    },
  });

  // As in the server: tenancy depends on row-level security, so the worker never connects as a
  // role that escapes it (architecture rule 4). An unreachable database is retried for a while;
  // a role confirmed unsafe, or a database that never answers, stops the process.
  const roleCheck = await waitForSafeDatabaseRole(
    {
      checkRole: (signal) => checkDatabaseRole(pool, signal),
      clock: systemClock,
      random: systemRandom,
      sleep: (durationMs) => sleep(durationMs),
      log: logger,
    },
    { timeoutMs: databaseStartupTimeoutMs },
  );
  switch (roleCheck.kind) {
    case 'safe':
      logger.info({ role: roleCheck.role }, 'the database role is subject to row-level security');
      break;
    case 'unsafe':
      logger.fatal(
        { role: roleCheck.error.role, bypasses: roleCheck.error.bypasses },
        roleCheck.error.message,
      );
      await healthServer.close();
      await pool.end();
      process.exit(1);
      break;
    case 'unreachable':
      logger.fatal(
        {
          err: roleCheck.lastError,
          attempts: roleCheck.attempts,
          database_startup_timeout_ms: databaseStartupTimeoutMs,
        },
        'could not reach the database to check its role; refusing to start',
      );
      await healthServer.close();
      await pool.end();
      process.exit(1);
      break;
    default:
      assertNever(roleCheck);
  }

  // A volume the worker cannot write, or an image without git, would fail every project's
  // repository; refuse to start instead, so the health check shows it (ADR 0025).
  const git = createGit({ timeoutMs: repositories.gitTimeoutMs, host: process.env });
  const usable = await checkRepositoriesDir(
    { git, dir: repositories.dir },
    AbortSignal.timeout(repositories.gitTimeoutMs),
  );
  if (!usable.ok) {
    logger.fatal(
      { err: usable.error.cause, reason: usable.error.kind },
      usable.error.kind === 'not-writable'
        ? 'cannot write to the repositories folder, CREWBOARD_REPOS_DIR'
        : 'git does not run',
    );
    await healthServer.close();
    await pool.end();
    process.exit(1);
  }
  logger.info({ git_version: usable.value }, 'the repositories folder is writable');
  if (imports.allowedHosts.length > 0 && !canPinAddress(usable.value)) {
    logger.fatal(
      { git_version: usable.value },
      'importing from addresses needs git 2.37 or newer; update git or empty CREWBOARD_IMPORT_ALLOWED_HOSTS',
    );
    await healthServer.close();
    await pool.end();
    process.exit(1);
  }

  let connection: NativeConnection;
  try {
    connection = await NativeConnection.connect({ address: temporalAddress });
  } catch (error) {
    logger.fatal(
      { err: error, temporal_address: temporalAddress },
      'could not connect to Temporal',
    );
    await healthServer.close();
    await pool.end();
    process.exit(1);
  }
  // The outbox consumers start workflows through a client of their own, closed once the
  // dispatcher has stopped.
  let clientConnection: Connection;
  try {
    clientConnection = await Connection.connect({ address: temporalAddress });
  } catch (error) {
    logger.fatal(
      { err: error, temporal_address: temporalAddress },
      'could not connect to Temporal',
    );
    await healthServer.close();
    await connection.close();
    await pool.end();
    process.exit(1);
  }
  const client = new Client({
    connection: clientConnection,
    namespace: temporalNamespace,
    interceptors: tracingClientInterceptors(),
  });

  const eventStore = createEventStore({
    clock: systemClock,
    ids: systemIdGenerator,
    catalogue: eventCatalogue,
    traceparent: () => currentTraceCarrier().traceparent,
  });
  const tracer = createUseCaseTracer();
  /**
   * Every outbox consumer, in delivery order. With none, the dispatcher stays idle, so no event
   * is marked delivered that nothing received (ADR 0021).
   */
  const outboxConsumers: readonly OutboxConsumer[] = [
    repositoryProvisioner({ client, taskQueue, eventStore }),
    stageJobCompleter({ client }),
    pipelineStarter({ client, taskQueue, tracer }),
    reviewSignaller({ client }),
    plannerStarter({ client, taskQueue }),
    importStarter({ client, taskQueue }),
    summaryStarter({ client, taskQueue }),
  ];
  const dispatcherRuns = outboxConsumers.length > 0;

  const importDeps = {
    git: createGit({ timeoutMs: imports.timeoutMs, host: process.env }),
    reposDir: repositories.dir,
    maxBytes: imports.maxBytes,
    clone: { allowedHosts: imports.allowedHosts, network: internet },
  };

  const summaryDeps = {
    git: createGit({ timeoutMs: summaryGitTimeoutMs, host: process.env }),
    reposDir: repositories.dir,
  };

  let worker: Worker;
  try {
    worker = await Worker.create({
      connection,
      namespace: temporalNamespace,
      taskQueue,
      ...workflowSource(workflowBundlePath),
      ...workerTracing(telemetry, workflowBundlePath !== undefined),
      activities: {
        ...createPipelineActivities({
          readPipeline: (request, signal) =>
            readPipeline({ git, reposDir: repositories.dir }, request, signal),
          steps: pipelineStepsInPostgres({
            pool,
            eventStore,
            clock: systemClock,
            ids: systemIdGenerator,
            tracer,
            main: projectMain({ git, reposDir: repositories.dir }),
          }),
          random: systemRandom,
        }),
        ...createPlannerActivities({
          readMain: (request, signal) =>
            readMainCommit({ git, reposDir: repositories.dir }, request, signal),
          steps: plannerStepsInPostgres({
            pool,
            eventStore,
            clock: systemClock,
            ids: systemIdGenerator,
            tracer,
          }),
        }),
        ...createImportActivities({
          files: {
            prepare: (target, from, onPhase, signal) =>
              prepareImport(importDeps, target, from, onPhase, signal),
            place: (target: ImportTarget) => placeImport(importDeps, target),
            removeUnrecorded: (target) => removeUnrecordedRepository(importDeps, target),
            discard: (target) => discardImportFiles(importDeps, target),
          },
          steps: importStepsInPostgres({ pool, eventStore, clock: systemClock, tracer }),
          limiter: createLimiter(maxConcurrentImports),
          timeoutMs: imports.timeoutMs,
        }),
        ...createSummaryActivities({
          clock: systemClock,
          tracer,
          store: createProjectSummaryStore({ pool }),
          readMain: (request, signal) => readMainCommit(summaryDeps, request, signal),
          summarize: (request, commit, signal) => readSummary(summaryDeps, request, commit, signal),
          limiter: createLimiter(maxConcurrentSummaries),
        }),
        ...createRepositoryActivities({
          createRepository: (request, signal) =>
            createRepository({ git, reposDir: repositories.dir, seedsDir }, request, signal),
          recordRepository: recordRepositoryInPostgres({
            pool,
            eventStore,
            clock: systemClock,
            tracer,
          }),
        }),
      },
      // In-flight activities get what is left of the shutdown timeout after the outbox drain;
      // then they are cancelled.
      shutdownGraceTime: dispatcherRuns
        ? shutdownTimeoutMs - outbox.drainTimeoutMs
        : shutdownTimeoutMs,
    });
  } catch (error) {
    logger.fatal({ err: error, namespace: temporalNamespace }, 'could not create the worker');
    await healthServer.close();
    await clientConnection.close();
    await connection.close();
    await pool.end();
    process.exit(1);
  }
  created.worker = worker;

  const running = worker.run();

  let dispatcher: RunningDispatcher | undefined;
  let notifications: RunningNotifications | undefined;
  if (dispatcherRuns) {
    const started = startOutboxDispatcher(
      {
        backlog: (options) => outboxBacklog(pool, options),
        deliverBatch: (orgId, signal) =>
          deliverOutboxBatch(
            {
              pool,
              catalogue: eventCatalogue,
              consumers: outboxConsumers,
              inTrace: (traceparent, work) => inRemoteTrace({ traceparent }, work),
            },
            orgId,
            signal,
          ),
        clock: systemClock,
        random: systemRandom,
        sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
        log: logger,
      },
      outbox,
    );
    dispatcher = started;
    logger.info(
      { consumers: outboxConsumers.map((consumer) => consumer.name) },
      'the outbox dispatcher started',
    );
    // Read from Postgres on every scrape, so it keeps rising if the loop stalls or dies. Only
    // while the dispatcher runs: idle, the lag would only grow and would alert on nothing.
    registerGauge({
      name: 'crewboard.outbox.lag_seconds',
      description:
        'How long the oldest undelivered outbox event has waited; 0 when none is waiting.',
      unit: 's',
      observe: outboxLagReader({
        lagSeconds: (signal) => outboxLagSeconds(pool, signal),
        log: logger,
      }),
    });
    // A notification starts a round early; polling still delivers whatever one misses. Every
    // reconnect starts a round too, for events written while the listener was away.
    notifications = startOutboxNotifications({
      connect: () =>
        createListenConnection({
          connectionString: databaseUrl,
          applicationName: 'crewboard-worker-listen',
        }),
      onNotification: () => {
        started.wake();
      },
      onListening: () => {
        started.wake();
      },
      random: systemRandom,
      sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
      log: logger,
    });
  } else {
    logger.info('the outbox dispatcher is idle: no consumer is registered');
  }

  // Every worker instance runs it; the database function skips rows another is clearing (ADR 0042).
  const progressRetention = startProgressRetention(
    {
      deleteBatch: (options) => deleteOldRunProgress(pool, options),
      clock: systemClock,
      sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
      log: logger,
    },
    { retentionDays: progressRetentionDays },
  );
  logger.info({ retention_days: progressRetentionDays }, 'old run progress is deleted hourly');

  const importSweep = startPeriodic(
    {
      run: async (signal) => {
        const removed = await sweepImportFiles(
          {
            reposDir: repositories.dir,
            runningImports: (orgId, stop) =>
              runningImportIds(pool, orgId, AbortSignal.any([stop, AbortSignal.timeout(30_000)])),
            clock: systemClock,
          },
          signal,
        );
        if (removed.uploads + removed.scratch > 0) {
          logger.info(removed, 'removed files that imports left behind');
        }
      },
      sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
      log: logger,
    },
    { name: 'import sweep', intervalMs: hourMs },
  );

  // Every worker instance runs it; two that ask for the same summary only look at main once more.
  const summarySweep = startPeriodic(
    {
      run: async (signal) => {
        const asked = await sweepSummaries(
          {
            stalePage: (afterId, stop) =>
              staleProjectSummaries(
                pool,
                { afterId, limit: 100 },
                AbortSignal.any([stop, AbortSignal.timeout(30_000)]),
              ),
            makeOne: (project, stop) =>
              client.withAbortSignal(stop, async () => {
                await (await requestSummary({ client, taskQueue }, project)).result();
              }),
          },
          signal,
        );
        if (asked > 0) {
          logger.info({ projects: asked }, 'made missing and old repository summaries again');
        }
      },
      sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
      log: logger,
    },
    { name: 'summary sweep', intervalMs: hourMs },
  );

  let shutdown: Promise<ShutdownOutcome> | undefined;

  function onSignal(signal: NodeJS.Signals): void {
    if (shutdown !== undefined) {
      return;
    }
    logger.info({ signal }, 'shutting down');
    shutdown = shutDown(
      {
        stopCleanups: () =>
          Promise.all([progressRetention.stop(), importSweep.stop(), summarySweep.stop()]),
        stopNotifications: () => notifications?.stop() ?? Promise.resolve(),
        stopDispatcher: () => dispatcher?.stop() ?? Promise.resolve(),
        closeClient: () => clientConnection.close(),
        stopWorker: async () => {
          worker.shutdown();
          await running;
        },
        stopHealthChecks: () => healthServer.close(),
        closeConnection: () => connection.close(),
        closePool: () => pool.end(),
        flushTelemetry: () => telemetry.shutdown(),
      },
      shutdownTimeoutMs + closeMarginMs,
      logger,
    );
    void shutdown.then((outcome) => {
      if (outcome === 'stopped') {
        logger.info('worker stopped');
        return;
      }
      // The step that timed out or failed has already been logged.
      process.exit(1);
    });
  }
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  logger.info(
    {
      task_queue: taskQueue,
      namespace: temporalNamespace,
      health_port: healthServer.port,
      workflow_bundle: workflowBundlePath ?? 'built from source',
    },
    'worker started',
  );
  try {
    await running;
  } catch (error) {
    // During shutdown the same failure fails the stopWorker step, which logs it once.
    if (shutdown === undefined) {
      logger.fatal({ err: error }, 'the worker stopped unexpectedly');
      await notifications?.stop();
      await dispatcher?.stop();
      await clientConnection.close();
      await healthServer.close();
      await connection.close();
      await pool.end();
      process.exit(1);
    }
  }
}
