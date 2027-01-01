// The server's composition root: wires real adapters to the server, starts it, and shuts it down
// gracefully on SIGTERM or SIGINT. main.ts loads it once telemetry is running.
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  agentArtifactStoreIn,
  agentProfileStoreIn,
  agentReviewStoreIn,
  checkDatabaseRole,
  createAgentProfileReader,
  createDependencyReader,
  createEventStore,
  createIdempotentWrites,
  createIdentityStore,
  createInviteReader,
  createJoinGateway,
  createMemberReader,
  createPool,
  deleteExpiredIdempotencyRecords,
  pingDatabase,
  createProjectReader,
  createProjectSummaryStore,
  createRunnerRegistry,
  createStageJobReader,
  createToolCallLog,
  toolCallLogIn,
  pairingCodes,
  progressStoreIn,
  runnerStoreIn,
  stageJobStoreIn,
  readJobTraceparent,
  createBriefReader,
  createRunReader,
  createReviewReader,
  createTicketHistoryReader,
  createTicketReader,
  reviewStoreIn,
  briefStoreIn,
  projectStoreIn,
  createRepositoryReader,
  importStoreIn,
  ticketStoreIn,
  blockerStoreIn,
  draftStoreIn,
  labelStoreIn,
  inviteStoreIn,
  memberStoreIn,
  signedInStoreIn,
  waitForSafeDatabaseRole,
  type TransactionPool,
} from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import { createGit } from '@crewboard/git';
import { assertNever } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import { createUseCaseTracer, type Telemetry, currentTraceCarrier } from '@crewboard/telemetry';
import { createCapabilityTokens } from './auth/capability-tokens.ts';
import type { ServerConfig } from './config.ts';
import { createFeedHub } from './feed/hub.ts';
import { systemFeedTimers } from './feed/timers.ts';
import { createFeedEvents, startFeedNotifications } from './feed/wiring.ts';
import { startIdempotencyCleanup } from './idempotency-cleanup.ts';
import { agentCallLimit } from './mcp/route.ts';
import {
  ceremonyLimit,
  createRateLimiter,
  inviteLimit,
  pairingRequestLimit,
  sessionRequestLimit,
} from './http/rate-limit.ts';
import { currentTraceId } from './http/trace-id.ts';
import {
  checkRepositoriesReadable,
  createBundleTempDir,
  createRepositoryBundler,
} from './repositories/bundles.ts';
import { createRepositoryExporter } from './repositories/exports.ts';
import { createGitSlots } from './repositories/git-slots.ts';
import { createImportUploads } from './repositories/import-uploads.ts';
import { createRunDiffer } from './repositories/run-diffs.ts';
import { createRunBranches, maxRunBranchCommits } from './repositories/run-branches.ts';
import { buildServer } from './server.ts';
import { shutDown } from './shutdown.ts';

export async function startServer(config: ServerConfig, telemetry: Telemetry): Promise<void> {
  const { host, port, logLevel, shutdownTimeoutMs, databaseStartupTimeoutMs, databaseUrl } = config;

  // The pool is created once the server's logger exists; until then nothing can query it.
  const lazyPool: TransactionPool = { connect: () => pool.connect() };
  const eventStore = createEventStore({
    clock: systemClock,
    ids: systemIdGenerator,
    catalogue: eventCatalogue,
    traceparent: () => currentTraceCarrier().traceparent,
  });
  const feedHub = createFeedHub();
  const progressHub = createFeedHub();
  const { reposDir, bundles, maxBranchBytes, maxImportBytes, importHosts, diffs } =
    config.repositories;
  // git never runs longer than a whole bundle build may.
  const git = createGit({ timeoutMs: bundles.buildTimeoutMs, host: process.env });
  const bundleTempDir = await createBundleTempDir();
  // Building bundles, importing runs' branches and downloads share one cap on the git work the
  // server runs.
  const gitSlots = createGitSlots(bundles.maxConcurrentBuilds);
  const gitLog = {
    warn: (fields: object, message: string) => {
      app.log.warn(fields, message);
    },
  };
  const app = await buildServer(
    {
      logLevel,
      requestTimeoutMs: config.requestTimeoutMs,
      trustedProxies: config.trustedProxies,
      ...(config.webRoot === undefined ? {} : { webRoot: config.webRoot }),
    },
    {
      checkDatabase: (signal) => pingDatabase(pool, signal),
      auth: {
        webAuthn: config.webAuthn,
        clock: systemClock,
        ids: systemIdGenerator,
        random: systemRandom,
        identityStore: createIdentityStore({
          pool: lazyPool,
          eventStore,
          clock: systemClock,
        }),
        signedInStoreIn: (transaction) => signedInStoreIn(transaction, systemClock),
        members: {
          reader: createMemberReader({ pool: lazyPool }),
          storeIn: (transaction) => memberStoreIn(transaction, eventStore),
        },
        invites: {
          reader: createInviteReader({ pool: lazyPool }),
          storeIn: (transaction) => inviteStoreIn(transaction, eventStore),
          gateway: createJoinGateway({ pool: lazyPool, eventStore }),
        },
        idempotentWrites: createIdempotentWrites({ pool: lazyPool, clock: systemClock }),
        traceId: currentTraceId,
        tracer: createUseCaseTracer(),
        ceremonyLimiter: createRateLimiter({ clock: systemClock, ...ceremonyLimit }),
        inviteLimiter: createRateLimiter({ clock: systemClock, ...inviteLimit }),
        sessionLimiter: createRateLimiter({ clock: systemClock, ...sessionRequestLimit }),
      },
      feed: {
        hub: feedHub,
        events: createFeedEvents(lazyPool, eventStore),
        limits: config.feed,
        timers: systemFeedTimers,
      },
      projects: {
        projectStoreIn: (transaction) => projectStoreIn(transaction, eventStore),
        projectReader: createProjectReader({ pool: lazyPool, eventStore }),
        importStoreIn: (transaction) => importStoreIn(transaction, eventStore),
        importUploads: createImportUploads({ reposDir }),
        maxImportBytes,
        importHosts,
        repositoryReader: createRepositoryReader({ pool: lazyPool }),
        exporter: createRepositoryExporter({
          ...{ git, reposDir, tempDir: bundleTempDir, slots: gitSlots, log: gitLog },
          limits: { buildTimeoutMs: bundles.buildTimeoutMs },
        }),
      },
      runners: {
        registry: createRunnerRegistry({ pool: lazyPool, eventStore }),
        runnerStoreIn: (transaction) => runnerStoreIn(transaction, eventStore),
        codes: pairingCodes,
        pairingLimiter: createRateLimiter({ clock: systemClock, ...pairingRequestLimit }),
      },
      stageJobs: {
        stageJobStoreIn: (transaction) => stageJobStoreIn(transaction, eventStore),
        jobTraceparentIn: readJobTraceparent,
        leaseDurationMs: config.leaseDurationMs,
        stageJobReader: createStageJobReader({ pool: lazyPool }),
        bundler: createRepositoryBundler({
          git,
          reposDir,
          tempDir: bundleTempDir,
          limits: bundles,
          slots: gitSlots,
          log: gitLog,
        }),
        progressStoreIn,
        branches: createRunBranches({
          git,
          reposDir,
          tempDir: bundleTempDir,
          slots: gitSlots,
          limits: { timeoutMs: bundles.buildTimeoutMs, maxCommits: maxRunBranchCommits },
          log: gitLog,
        }),
        capabilityTokens: createCapabilityTokens({
          privateKey: config.capabilities.privateKey,
          clock: systemClock,
        }),
        capabilityLifetimeMs: config.capabilities.lifetimeMs,
        agentTools: {
          log: createToolCallLog({ pool: lazyPool, eventStore }),
          dependencyReader: createDependencyReader({ pool: lazyPool }),
          summaryReader: createProjectSummaryStore({ pool: lazyPool }),
          logIn: (transaction) => toolCallLogIn(transaction, eventStore),
          artifactStoreIn: (transaction) => agentArtifactStoreIn(transaction, eventStore),
          reviewStoreIn: (transaction) => agentReviewStoreIn(transaction, eventStore),
          maxArtifactBytes: config.maxArtifactBytes,
        },
        agentCallLimiter: createRateLimiter({ clock: systemClock, ...agentCallLimit }),
        maxBranchBytes,
        tempDir: bundleTempDir,
        runReader: createRunReader({ pool: lazyPool, eventStore }),
        traceUrlTemplate: config.traceUrlTemplate,
        progressHub,
        agentProfiles: {
          reader: createAgentProfileReader({ pool: lazyPool }),
          storeIn: (transaction) => agentProfileStoreIn(transaction, eventStore),
        },
      },
      tickets: {
        ticketStoreIn: (transaction) => ticketStoreIn(transaction, eventStore),
        blockerStoreIn: (transaction) => blockerStoreIn(transaction, eventStore),
        draftStoreIn: (transaction) => draftStoreIn(transaction, eventStore),
        labelStoreIn: (transaction) => labelStoreIn(transaction, eventStore),
        ticketReader: createTicketReader({ pool: lazyPool, eventStore }),
        ticketHistoryReader: createTicketHistoryReader({
          pool: lazyPool,
          eventStore,
          catalogue: eventCatalogue,
        }),
        reviewStoreIn: (transaction) => reviewStoreIn(transaction, eventStore),
        reviewReader: createReviewReader({ pool: lazyPool, eventStore }),
        // A diff takes one of the git slots bundles and runs' branches share.
        differ: createRunDiffer({ git, reposDir, limits: diffs, slots: gitSlots }),
        briefStoreIn: (transaction) => briefStoreIn(transaction, eventStore),
        briefReader: createBriefReader({ pool: lazyPool, eventStore }),
      },
    },
  );
  const pool = createPool({
    connectionString: databaseUrl,
    applicationName: 'crewboard-server',
    maxConnections: config.databasePoolSize,
    onIdleConnectionError: (error) => {
      app.log.error({ err: error }, 'an idle database connection failed');
    },
  });

  /** Before startup gives up: closes the pool and removes the bundles' temporary folder. */
  const stopEarly = async () => {
    await pool.end();
    await rm(bundleTempDir, { recursive: true, force: true });
  };

  // Tenancy depends on row-level security, which superusers and BYPASSRLS roles escape, so the
  // server never runs as one (architecture rule 4). An unreachable database is retried for a while;
  // a role confirmed unsafe, or a database that never answers, stops the process.
  const roleCheck = await waitForSafeDatabaseRole(
    {
      checkRole: (signal) => checkDatabaseRole(pool, signal),
      clock: systemClock,
      random: systemRandom,
      sleep: (durationMs) => sleep(durationMs),
      log: app.log,
    },
    { timeoutMs: databaseStartupTimeoutMs },
  );
  switch (roleCheck.kind) {
    case 'safe':
      app.log.info({ role: roleCheck.role }, 'the database role is subject to row-level security');
      break;
    case 'unsafe':
      app.log.fatal(
        { role: roleCheck.error.role, bypasses: roleCheck.error.bypasses },
        roleCheck.error.message,
      );
      await stopEarly();
      process.exit(1);
      break;
    case 'unreachable':
      app.log.fatal(
        { err: roleCheck.lastError, attempts: roleCheck.attempts, databaseStartupTimeoutMs },
        'could not reach the database to check its role; refusing to start',
      );
      await stopEarly();
      process.exit(1);
      break;
    default:
      assertNever(roleCheck);
  }

  // Runners fetch their jobs' repositories through the server (ADR 0028). A server that cannot
  // read them refuses to start, so its health shows the problem rather than every fetch failing.
  const repositories = await checkRepositoriesReadable(
    { git, dir: reposDir },
    AbortSignal.timeout(databaseStartupTimeoutMs),
  );
  if (!repositories.ok) {
    app.log.fatal(
      { err: repositories.error.cause },
      repositories.error.kind === 'git-missing'
        ? 'git does not run'
        : 'cannot read and write the repositories folder, CREWBOARD_REPOS_DIR',
    );
    await stopEarly();
    process.exit(1);
  }
  app.log.info({ git: repositories.value }, 'the repositories folder is readable and writable');

  const cleanup = startIdempotencyCleanup({
    deleteExpired: (options) => deleteExpiredIdempotencyRecords(pool, options),
    clock: systemClock,
    sleep: (durationMs, signal) => sleep(durationMs, undefined, { signal }),
    log: app.log,
  });

  const feedNotifications = startFeedNotifications({
    connectionString: databaseUrl,
    applicationName: 'crewboard-server-feed',
    hub: feedHub,
    progressHub,
    random: systemRandom,
    log: app.log,
  });

  let shuttingDown = false;
  function onSignal(signal: NodeJS.Signals): void {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    void shutDown(
      {
        stopServer: () => app.close(),
        // After the server has stopped, so no download is still reading a bundle.
        stopBackgroundWork: () =>
          Promise.all([
            cleanup.stop(),
            feedNotifications.stop(),
            rm(bundleTempDir, { recursive: true, force: true }),
          ]),
        closePool: () => pool.end(),
        flushTelemetry: () => telemetry.shutdown(),
      },
      shutdownTimeoutMs,
      app.log,
    ).then((outcome) => {
      if (outcome === 'stopped') {
        app.log.info('server stopped');
        return;
      }
      // The step that timed out or failed has already been logged.
      process.exit(1);
    });
  }
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  await app.listen({ host, port });
}
