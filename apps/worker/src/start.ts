// The worker's composition root: connects to Temporal, wires the activities to their real
// dependencies, and shuts down gracefully on SIGTERM or SIGINT. main.ts loads it once telemetry
// is running.
import { fileURLToPath } from 'node:url';
import type { Telemetry } from '@crewboard/telemetry';
import { NativeConnection, Runtime, Worker } from '@temporalio/worker';
import { createExampleActivities } from './activities/example-activities.ts';
import type { WorkerConfig } from './config.ts';
import { startHealthServer, type HealthServer } from './health.ts';
import { coreLogLevel, createLogger, toTemporalLogger } from './logger.ts';
import { shutDown, type ShutdownOutcome } from './shutdown.ts';
import { performStandInStage } from './stand-in-stage.ts';

/** Time beyond the activities' grace period for the worker to wind down and the connection to close. */
const closeMarginMs = 5_000;

export async function startWorker(config: WorkerConfig, telemetry: Telemetry): Promise<void> {
  const { temporalAddress, temporalNamespace, taskQueue, logLevel, shutdownTimeoutMs, health } =
    config;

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

  let connection: NativeConnection;
  let worker: Worker;
  try {
    connection = await NativeConnection.connect({ address: temporalAddress });
  } catch (error) {
    logger.fatal(
      { err: error, temporal_address: temporalAddress },
      'could not connect to Temporal',
    );
    process.exit(1);
  }
  try {
    worker = await Worker.create({
      connection,
      namespace: temporalNamespace,
      taskQueue,
      workflowsPath: fileURLToPath(new URL('./workflows/index.ts', import.meta.url)),
      activities: createExampleActivities({ performStage: performStandInStage }),
      // In-flight activities get this long to finish after shutdown starts; then they are cancelled.
      shutdownGraceTime: shutdownTimeoutMs,
    });
  } catch (error) {
    logger.fatal({ err: error, namespace: temporalNamespace }, 'could not create the worker');
    await connection.close();
    process.exit(1);
  }

  // Reports 503 until run() below moves the worker to RUNNING, and again once it stops.
  let healthServer: HealthServer;
  try {
    healthServer = await startHealthServer({ ...health, workerState: () => worker.getState() });
  } catch (error) {
    logger.fatal(
      { err: error, health_host: health.host, health_port: health.port },
      'could not start the health check',
    );
    await connection.close();
    process.exit(1);
  }

  const running = worker.run();
  let shutdown: Promise<ShutdownOutcome> | undefined;

  function onSignal(signal: NodeJS.Signals): void {
    if (shutdown !== undefined) {
      return;
    }
    logger.info({ signal }, 'shutting down');
    shutdown = shutDown(
      {
        stopWorker: async () => {
          worker.shutdown();
          await running;
        },
        stopHealthChecks: () => healthServer.close(),
        closeConnection: () => connection.close(),
        flushTelemetry: () => telemetry.shutdown(),
      },
      shutdownTimeoutMs + closeMarginMs,
    );
    shutdown.then(
      (outcome) => {
        if (outcome === 'stopped') {
          logger.info('worker stopped');
          return;
        }
        logger.error(
          { shutdown_timeout_ms: shutdownTimeoutMs },
          'shutdown timed out; exiting anyway',
        );
        process.exit(1);
      },
      (error: unknown) => {
        logger.fatal({ err: error }, 'the worker failed while shutting down');
        process.exit(1);
      },
    );
  }
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  logger.info(
    { task_queue: taskQueue, namespace: temporalNamespace, health_port: healthServer.port },
    'worker started',
  );
  try {
    await running;
  } catch (error) {
    // During shutdown the same failure reaches the handler above, which logs it once.
    if (shutdown === undefined) {
      logger.fatal({ err: error }, 'the worker stopped unexpectedly');
      await healthServer.close();
      await connection.close();
      process.exit(1);
    }
  }
}
