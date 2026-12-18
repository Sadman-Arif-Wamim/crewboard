// The runner's composition root: loads or makes its credential, then claims and runs stage jobs
// until SIGTERM or SIGINT, when it settles the job in flight and stops. main.ts loads it once
// telemetry is running.
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGit, pathInside } from '@crewboard/git';
import { RunnerId } from '@crewboard/kernel';
import { systemClock, systemRandom } from '@crewboard/kernel/system';
import { createCrewboardClient } from '@crewboard/sdk';
import { createUseCaseTracer, type Telemetry } from '@crewboard/telemetry';
import { builtInAgentCommand, runAgentJob } from './agent-job.ts';
import { runPlannerJob } from './planner-job.ts';
import { pairingApi, repositoryApi, stageJobApi } from './api.ts';
import { startClaimLoop } from './claim-loop.ts';
import type { RunnerConfig } from './config.ts';
import {
  credentialFileName,
  describeProblem,
  readCredential,
  writeCredential,
  type StoredCredential,
} from './credential-file.ts';
import { createLogger, type Logger } from './logger.ts';
import { pairRunner } from './pairing.ts';
import { allowlistedEnvironment } from './programs.ts';
import { runApi } from './run-api.ts';
import { shutDown, type ShutdownOutcome } from './shutdown.ts';
import { inWorkspaces } from './workspace-handler.ts';
import { createWorkspaces } from './workspace.ts';

/**
 * Bounds a whole repository download, which can be large, where other calls get the SDK's
 * 30 seconds; and each git command, such as fetching a large bundle into the cache.
 */
const repositoryTimeoutMs = 10 * 60_000;

const abortableSleep = (durationMs: number, signal: AbortSignal) =>
  sleep(durationMs, undefined, { signal });

/** Ends the process once telemetry is flushed, logging first why. */
async function exitWith(code: number, logger: Logger, telemetry: Telemetry): Promise<never> {
  await telemetry.shutdown().catch((error: unknown) => {
    logger.error({ err: error }, 'could not flush telemetry');
  });
  logger.flush();
  process.exit(code);
}

/** The credential from the data folder, or a new one from pairing; undefined if stopped first. */
async function credentialOf(
  config: RunnerConfig,
  logger: Logger,
  telemetry: Telemetry,
  signal: AbortSignal,
): Promise<StoredCredential | undefined> {
  const stored = await readCredential({ dir: config.dataDir });
  if (!stored.ok) {
    logger.fatal({ problem: stored.error.kind }, describeProblem(stored.error, config.dataDir));
    return exitWith(1, logger, telemetry);
  }
  if (stored.value !== undefined) {
    if (stored.value.orgId !== config.orgId) {
      logger.fatal(
        'the stored credential is for another organization than CREWBOARD_RUNNER_ORG_ID; delete it to pair with this one',
      );
      return exitWith(1, logger, telemetry);
    }
    return stored.value;
  }
  const client = createCrewboardClient({ baseUrl: config.serverUrl });
  const paired = await pairRunner(
    {
      api: pairingApi(client, config.orgId),
      random: systemRandom,
      sleep: abortableSleep,
      log: logger,
    },
    config.name,
    signal,
  );
  switch (paired.kind) {
    case 'stopped':
      return undefined;
    case 'unknown-organization':
      logger.fatal('the server has no organization with the ID CREWBOARD_RUNNER_ORG_ID names');
      return exitWith(1, logger, telemetry);
    case 'refused':
      logger.fatal(
        { code: paired.code },
        'the server refused the runner’s name, CREWBOARD_RUNNER_NAME',
      );
      return exitWith(1, logger, telemetry);
    case 'paired': {
      const runnerId = RunnerId.parse(paired.runnerId);
      if (!runnerId.ok) {
        throw new Error('The server answered a runner ID that does not parse.');
      }
      const credential = {
        orgId: config.orgId,
        runnerId: runnerId.value,
        credential: paired.credential,
      };
      await writeCredential({ dir: config.dataDir }, credential);
      logger.info(
        { runner_id: runnerId.value },
        'paired; the credential is stored in the data folder',
      );
      return credential;
    }
  }
}

export async function startRunner(config: RunnerConfig, telemetry: Telemetry): Promise<void> {
  const logger = createLogger({ level: config.logLevel });
  const stopping = new AbortController();
  let shutdown: Promise<ShutdownOutcome> | undefined;
  let stopClaiming: () => Promise<unknown> = () => Promise.resolve();

  function onSignal(signal: NodeJS.Signals): void {
    if (shutdown !== undefined) {
      return;
    }
    logger.info({ signal }, 'shutting down');
    stopping.abort();
    shutdown = shutDown(
      { stopClaiming: () => stopClaiming(), flushTelemetry: () => telemetry.shutdown() },
      config.shutdownTimeoutMs,
      logger,
    );
    void shutdown.then((outcome) => {
      if (outcome === 'stopped') {
        logger.info('runner stopped');
        return;
      }
      // The step that timed out or failed has already been logged.
      process.exit(1);
    });
  }
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  logger.info({ runner_name: config.name, org_id: config.orgId }, 'runner starting');
  const agentCommand = config.agent.command ?? builtInAgentCommand();
  if (config.agent.command === undefined) {
    logger.warn(
      'CREWBOARD_RUNNER_AGENT_COMMAND is not set, so this runner uses the built-in simulated agent: it plays scripts, not real work. Set it to run a real agent.',
    );
  }
  // Read now, so a variable the configuration names but the host lacks is simply absent.
  const agentEnv = allowlistedEnvironment(process.env, config.agent.passEnv);
  const testEnv = allowlistedEnvironment(process.env);
  const stored = await credentialOf(config, logger, telemetry, stopping.signal);
  if (stored === undefined) {
    return;
  }
  // Workspaces a previous run left, such as after a crash, belong to jobs whose leases have run
  // out: nothing will finish them.
  const git = createGit({ timeoutMs: repositoryTimeoutMs, host: process.env });
  const workspaces = createWorkspaces({ git, dataDir: config.dataDir });
  logger.info(await workspaces.sweep(stopping.signal), 'removed what earlier runs left');
  const client = createCrewboardClient({ baseUrl: config.serverUrl });
  const downloads = createCrewboardClient({
    baseUrl: config.serverUrl,
    timeoutMs: repositoryTimeoutMs,
  });
  const run = {
    api: runApi(downloads, config.orgId, stored.credential),
    toolsUrl: `${config.serverUrl}/v1/orgs/${config.orgId}/mcp`,
    git,
    agent: { command: agentCommand, env: agentEnv, startTimeoutMs: config.agent.startTimeoutMs },
    tests: { env: testEnv, timeoutMs: config.testTimeoutMs },
    // The downloads folder is swept at startup, so a bundle a crash left is removed then.
    bundlePathOf: (job: { readonly id: string }) =>
      pathInside(join(config.dataDir, 'downloads'), `${job.id}.branch.bundle`),
    log: logger,
  };
  const tracer = createUseCaseTracer('@crewboard/runner');
  const loop = startClaimLoop(
    {
      api: stageJobApi(client, config.orgId, stored.credential),
      handler: inWorkspaces(
        {
          orgId: config.orgId,
          repositories: repositoryApi(downloads, config.orgId, stored.credential),
          workspaces,
          maxBundleBytes: config.maxBundleBytes,
          log: logger,
        },
        {
          // One span per job, so the run's API calls and its agent's tool calls are one trace.
          // A planner's job plans a brief; every other job works a ticket (ADR 0037).
          run: (job, workspace, signal) =>
            tracer.inActiveSpan('runner.run_job', () =>
              job.briefId === null
                ? runAgentJob(run, job, workspace, signal)
                : runPlannerJob(run, job, workspace, signal),
            ),
        },
      ),
      clock: systemClock,
      random: systemRandom,
      sleep: abortableSleep,
      log: logger,
    },
    config.claims,
  );
  stopClaiming = () => loop.stop();
  logger.info({ runner_id: stored.runnerId }, 'runner started; claiming jobs');

  if ((await loop.ended) === 'revoked') {
    logger.fatal(
      { credential_file: credentialFileName },
      'the server no longer accepts this runner’s credential, so it was revoked. Delete the credential file in the data folder and start the runner again to pair it anew.',
    );
    await exitWith(1, logger, telemetry);
  }
}
