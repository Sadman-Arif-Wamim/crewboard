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
import { simulatedEngine, type RunnerProblem } from '@crewboard/domain';
import { builtInAgentCommand, runAgentJob } from './agent-job.ts';
import { runPlannerJob } from './planner-job.ts';
import { pairingApi, repositoryApi, stageJobApi } from './api.ts';
import { startClaimLoop } from './claim-loop.ts';
import { inJobTrace, tracedFetch } from './job-trace.ts';
import type { RunnerConfig } from './config.ts';
import {
  credentialFileName,
  describeProblem,
  readCredential,
  writeCredential,
  type StoredCredential,
} from './credential-file.ts';
import {
  checkEngine,
  createEngineSet,
  readRunnerFile,
  type EngineSet,
  type RunnerFile,
  type StartableEngine,
} from './engines.ts';
import { createLogger, type Logger } from './logger.ts';
import { pairRunner } from './pairing.ts';
import { runApi } from './run-api.ts';
import { besideTurnMs } from './run-limits.ts';
import { readSecretsFile, type EngineSecrets } from './secrets-file.ts';
import { createSandbox } from './sandbox/client.ts';
import { environmentIn, machinePlace, sandboxPlace, type ProgramPlace } from './sandbox/place.ts';
import { createReadiness } from './sandbox/readiness.ts';
import { shutDown, type ShutdownOutcome } from './shutdown.ts';
import { inWorkspaces } from './workspace-handler.ts';
import { createWorkspaces, type SharedWorkspace } from './workspace.ts';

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
  engines: EngineSet,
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
    { name: config.name, engines: engines.names() },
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
        'the server refused the runner’s name, CREWBOARD_RUNNER_NAME, or the name of an engine',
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

/** Where this runner's jobs run their programs, as its configuration says (ADR 0045). */
interface Surroundings {
  readonly place: ProgramPlace;
  /** Present with a sandbox: whether it can be used now. */
  readonly isReady?: (signal: AbortSignal) => Promise<boolean>;
  /** Why it cannot, when only a person can change that. */
  readonly problem?: () => RunnerProblem | null;
  readonly shared?: SharedWorkspace;
}

function surroundingsOf(config: RunnerConfig, logger: Logger): Surroundings {
  const { isolation } = config;
  switch (isolation.kind) {
    case 'sandbox': {
      const sandbox = createSandbox(isolation);
      const readiness = createReadiness({ sandbox, serverUrl: config.serverUrl, log: logger });
      return {
        place: sandboxPlace(sandbox, logger),
        isReady: (signal) => readiness.isReady(signal),
        problem: () => readiness.problem(),
        shared: {
          path: isolation.workspace,
          empty: (signal) => sandbox.emptyWorkspace(signal),
        },
      };
    }
    case 'none':
      logger.warn(
        'this runner has no sandbox: it runs only the simulated agent, and no project’s tests. Set CREWBOARD_RUNNER_SANDBOX.',
      );
      return { place: machinePlace({ host: process.env, unsafe: false }) };
    case 'unsafe':
      logger.warn(
        'CREWBOARD_RUNNER_UNSAFE_NO_SANDBOX is set: agents, and the code they write, run as this user with everything it can reach, this runner’s credential included',
      );
      return { place: machinePlace({ host: process.env, unsafe: true }) };
  }
}

/** Waits until the sandbox can be used; false if the runner is stopped first. */
async function untilReady(
  isReady: NonNullable<Surroundings['isReady']>,
  /** Called each time it cannot be used yet. */
  onWaiting: () => Promise<void>,
  pollMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  while (!(await isReady(signal))) {
    if (signal.aborted) {
      return false;
    }
    await onWaiting();
    await abortableSleep(pollMs, signal).catch(() => undefined);
  }
  return true;
}

/**
 * The engines this runner can start: the simulated agent, and each of the configuration file's
 * whose program and variables are there.
 */
async function enginesOf(
  configured: RunnerFile['engines'],
  place: ProgramPlace,
  secrets: EngineSecrets,
  logger: Logger,
): Promise<EngineSet> {
  const startable: StartableEngine[] = [
    {
      name: simulatedEngine,
      command: builtInAgentCommand(),
      env: environmentIn(place, process.env),
      builtIn: true,
      secrets: [],
      keys: [],
      allowHosts: [],
    },
  ];
  for (const engine of configured) {
    if (!place.runsConfiguredEngines) {
      logger.warn(
        { engine: engine.name },
        'not offering this engine: this runner has no sandbox to run it in. Set CREWBOARD_RUNNER_SANDBOX, or CREWBOARD_RUNNER_UNSAFE_NO_SANDBOX to run it with nothing to contain it.',
      );
      continue;
    }
    const checked = await checkEngine(engine, process.env, logger, place, secrets);
    if (checked !== undefined) {
      startable.push(checked);
    }
  }
  const engines = createEngineSet(startable);
  logger.info({ engines: engines.names() }, 'offering these engines');
  if (startable.length === 1) {
    logger.warn(
      'this runner offers only the built-in simulated agent: it plays scripts, not real work. List a real agent in the file CREWBOARD_RUNNER_CONFIG_FILE names.',
    );
  }
  return engines;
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
  // First of all: a file that others can read must be noticed even while the sandbox is away.
  const secrets = await readSecretsFile(config.secretsFile, process.env);
  if (!secrets.ok) {
    logger.fatal(`CREWBOARD_RUNNER_SECRETS_FILE: ${secrets.error.message}`);
    return exitWith(1, logger, telemetry);
  }
  const file = await readRunnerFile(config.engineFile);
  if (!file.ok) {
    logger.fatal(`CREWBOARD_RUNNER_CONFIG_FILE: ${file.error.message}`);
    return exitWith(1, logger, telemetry);
  }
  const { place, isReady, problem, shared } = surroundingsOf(config, logger);
  const setupHosts = file.value.setup.allowHosts;
  if (place.isContained && setupHosts.length === 0) {
    logger.info(
      'this runner lists no registries, so a project’s setup can download nothing. List them as setup.allow_hosts in the file CREWBOARD_RUNNER_CONFIG_FILE names.',
    );
  }
  const client = createCrewboardClient({ baseUrl: config.serverUrl, fetch: tracedFetch() });
  const jobsApi = (credential: string) =>
    stageJobApi(client, config.orgId, credential, {
      mostBesideTurnMs: besideTurnMs({
        startTimeoutMs: config.agentStartTimeoutMs,
        ...{ testTimeoutMs: config.testTimeoutMs, setupTimeoutMs: config.setupTimeoutMs },
        repositoryTimeoutMs,
      }),
      // Without a sandbox nothing keeps setup from the network.
      downloadsDependencies: place.runsTests && (!place.isContained || setupHosts.length > 0),
    });
  /** Shows a problem on the Agents page. A runner that never paired has only its log. */
  const reportProblem = async () => {
    const found = problem?.() ?? null;
    const known = await readCredential({ dir: config.dataDir });
    if (found === null || !known.ok || known.value?.orgId !== config.orgId) {
      return;
    }
    await jobsApi(known.value.credential)
      .claim([], stopping.signal, found)
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'could not tell the server of this runner’s problem');
      });
  };
  // Before pairing: which engines it offers depends on what is installed in the sandbox.
  const { idlePollMs } = config.claims;
  if (
    isReady !== undefined &&
    !(await untilReady(isReady, reportProblem, idlePollMs, stopping.signal))
  ) {
    return;
  }
  const engines = await enginesOf(file.value.engines, place, secrets.value, logger);
  const stored = await credentialOf(config, engines, logger, telemetry, stopping.signal);
  if (stored === undefined) {
    return;
  }
  // Workspaces a previous run left, such as after a crash, belong to jobs whose leases have run
  // out: nothing will finish them.
  const git = createGit({ timeoutMs: repositoryTimeoutMs, host: process.env });
  const workspaces = createWorkspaces({
    ...{ git, dataDir: config.dataDir },
    ...(shared === undefined ? {} : { shared }),
  });
  logger.info(await workspaces.sweep(stopping.signal), 'removed what earlier runs left');
  const downloads = createCrewboardClient({
    baseUrl: config.serverUrl,
    fetch: tracedFetch(),
    timeoutMs: repositoryTimeoutMs,
  });
  const run = {
    api: runApi(downloads, config.orgId, stored.credential),
    toolsUrl: `${config.serverUrl}/v1/orgs/${config.orgId}/mcp`,
    git,
    engines,
    place,
    startTimeoutMs: config.agentStartTimeoutMs,
    silenceTimeoutMs: config.agentSilenceTimeoutMs,
    tests: { env: environmentIn(place, process.env), timeoutMs: config.testTimeoutMs },
    setup: { allowHosts: setupHosts, timeoutMs: config.setupTimeoutMs },
    // The downloads folder is swept at startup, so a bundle a crash left is removed then.
    bundlePathOf: (job: { readonly id: string }) =>
      pathInside(join(config.dataDir, 'downloads'), `${job.id}.branch.bundle`),
    log: logger,
  };
  const tracer = createUseCaseTracer('@crewboard/runner');
  const loop = startClaimLoop(
    {
      api: jobsApi(stored.credential),
      handler: inWorkspaces(
        {
          orgId: config.orgId,
          repositories: repositoryApi(downloads, config.orgId, stored.credential),
          workspaces,
          maxBundleBytes: config.maxBundleBytes,
          log: logger,
        },
        {
          // A planner's job plans a brief; every other job works a ticket (ADR 0037).
          run: (job, workspace, signal) =>
            job.briefId === null
              ? runAgentJob(run, job, workspace, signal)
              : runPlannerJob(run, job, workspace, signal),
        },
      ),
      engines: () => engines.names(),
      ...(isReady === undefined ? {} : { isReady }),
      ...(problem === undefined ? {} : { problem }),
      clock: systemClock,
      random: systemRandom,
      sleep: abortableSleep,
      log: logger,
      inJob: inJobTrace(tracer),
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
