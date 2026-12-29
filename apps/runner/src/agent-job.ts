// A job's whole run (P1-25, P1-26, P1-31), in the workspace made for it: reads the ticket and gets
// the run's capability token through the API, runs the agent on it with the board's tools, commits what the agent changed under crewboard's identity, pushes
// the run's branch, runs the stage's test command, and answers the result the job completes with. A
// project's setup command runs before the agent, and again before the tests (ADR 0054).
// A failed test is a failed run, never a passed one, and so is an empty change, except from a QA
// stage: one that finds nothing to correct changes nothing, and its test command still decides.
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  parseCommitId,
  turnLimitMinutes,
  type CommitId,
  type RunChange,
  type SetupRun,
  type StageJobResult,
} from '@crewboard/domain';
import type { Git } from '@crewboard/git';
import { stageRole } from '@crewboard/pipeline-spec';
import {
  runAgent,
  type AgentCounts,
  type AgentLog,
  type AgentRun,
  type AgentRunOptions,
} from './agent-session.ts';
import type { ClaimedJob } from './api.ts';
import { runCommitMessage } from './commit-message.ts';
import type { EngineSet, StartableEngine } from './engines.ts';
import { findKeyInChange } from './key-in-change.ts';
import { removeNestedGit } from './nested-git.ts';
import { cleanOutput } from './programs.ts';
import { createRedactor, type Redactor } from './redact.ts';
import { newMarkerId, promptFor, type PromptTicket } from './prompt.ts';
import type { CapabilityApi } from './run-api.ts';
import type { ProgramPlace } from './sandbox/place.ts';
import { createProgressRecorder, type ProgressAnswer } from './progress.ts';
import { turnLimitsOf } from './run-limits.ts';
import type { ProgressEntry } from '@crewboard/domain';
import {
  bundleBranch,
  changedFiles,
  commitWork,
  failedRun,
  restoreFiles,
  runTests,
  stageAtBase,
  type RunCheckout,
} from './run-work.ts';
import type { SetupMade } from './setup-files.ts';
import {
  lacksLockfile,
  setUp,
  setUpAnew,
  setupFailureWords,
  type PreparedWorkspace,
  type SetupDeps,
} from './setup.ts';

/** A ticket as a runner reads it: its text for the prompt, and its key for the run's commit. */
export interface RunTicket extends PromptTicket {
  /** Such as `DEMO-12`; missing from the answer of a server of the release before keys. */
  readonly key?: string | undefined;
}

/** What the run asks the API, as the lease's holder. */
export interface RunApi {
  ticketOf(
    job: ClaimedJob,
    signal: AbortSignal,
  ): Promise<{ readonly kind: 'ticket'; readonly ticket: RunTicket } | LostLease>;
  sendProgress(
    job: ClaimedJob,
    entries: readonly ProgressEntry[],
    signal: AbortSignal,
  ): Promise<ProgressAnswer>;
  pushBranch(job: ClaimedJob, bundlePath: string, signal: AbortSignal): Promise<BranchPush>;
}

/** The lease is someone else's now, or the credential was revoked: the run stops. */
export type LostLease = { readonly kind: 'lost' } | { readonly kind: 'revoked' };

export type BranchPush =
  | { readonly kind: 'pushed'; readonly commit: string }
  | { readonly kind: 'too-large' }
  /** The server would not take the branch; a fault of the runner's, not the agent's. */
  | { readonly kind: 'refused'; readonly message: string }
  | LostLease;

export interface AgentJobDeps {
  readonly api: RunApi & CapabilityApi;
  /** Where the organization's agents reach the board's tools over MCP. */
  readonly toolsUrl: string;
  readonly git: Git;
  /** The engines the runner offers: a job names the one to run it with (ADR 0043). */
  readonly engines: EngineSet;
  /** Where the agent and the project's tests run (ADR 0045). */
  readonly place: ProgramPlace;
  /** How long an agent may take to answer initialize, and then session/new. */
  readonly startTimeoutMs: number;
  /** How long an agent may send nothing during its turn, whatever the stage's timeout. */
  readonly silenceTimeoutMs: number;
  readonly tests: { readonly env: Readonly<Record<string, string>>; readonly timeoutMs: number };
  /** The registries a project's setup may reach, and how long it may take. */
  readonly setup: Pick<SetupDeps, 'allowHosts' | 'timeoutMs'>;
  /** Where the job's branch bundle is written before it is pushed. */
  bundlePathOf(job: ClaimedJob): string;
  readonly log: AgentLog;
}

/** A checkout of the job's base commit on its run's branch. */
export interface AgentWorkspace {
  readonly path: string;
  readonly branch: string;
  readonly gitDir: string;
  /** The commit to read the pipeline at, which no agent's work has changed. */
  readonly pipelineCommit: CommitId;
}

export type AgentJobResult =
  { readonly kind: 'finished'; readonly result: StageJobResult } | { readonly kind: 'stopped' };

const stopped: AgentJobResult = { kind: 'stopped' };

function finished(result: StageJobResult): AgentJobResult {
  return { kind: 'finished', result };
}

/** The simulated agent that ships with the runner, started over stdio by the same Node. */
export function builtInAgentCommand(): readonly [string, ...string[]] {
  return [process.execPath, fileURLToPath(import.meta.resolve('@crewboard/sim/stdio'))];
}

/** A job that names an engine this runner does not offer. No other one is run in its place. */
export function noSuchEngine(job: ClaimedJob): AgentJobResult {
  return finished(
    failedRun('engine_unavailable', `The runner does not offer the engine ${job.engine}.`),
  );
}

/** How many removed repositories a run's progress lists; the log has them all. */
const maxNotedRepositories = 20;

/**
 * Runs the job's agent, and once it is dead makes its workspace safe for git. An engine that could
 * not start is no longer offered (ADR 0043).
 */
export async function runEngine(
  deps: Pick<AgentJobDeps, 'engines' | 'place' | 'startTimeoutMs' | 'silenceTimeoutMs' | 'log'>,
  engine: StartableEngine,
  options: Omit<
    AgentRunOptions,
    'engine' | 'start' | 'quotesErrorOutput' | 'startTimeoutMs' | 'silenceTimeoutMs' | 'log'
  >,
): Promise<AgentRun> {
  const { redact } = createRedactor(options.tools.token, engine.secrets);
  const surroundings = await deps.place.openRun(engine, options.tools.url, redact);
  let run: AgentRun;
  try {
    run = await runAgent({
      ...options,
      engine: { ...engine, env: { ...engine.env, ...surroundings.env } },
      start: deps.place.start,
      quotesErrorOutput: deps.place.isContained,
      tools: { ...options.tools, url: surroundings.toolsUrl },
      startTimeoutMs: deps.startTimeoutMs,
      silenceTimeoutMs: deps.silenceTimeoutMs,
      log: deps.log,
    });
  } finally {
    await surroundings.close();
  }
  const removed = await removeNestedGit(options.workspace);
  if (removed.length > 0) {
    deps.log.warn({ count: removed.length }, 'removed nested .git entries from the workspace');
    for (const path of removed.slice(0, maxNotedRepositories)) {
      options.progress.decided({
        kind: 'permission',
        title: `Keep a nested repository: ${redact(cleanOutput(path))}`,
        ...{ tool: 'other', decision: 'refused', reason: 'path_not_allowed' },
      });
    }
  }
  if (run.kind === 'failed' && run.reason === 'engine_unavailable') {
    deps.engines.drop(engine.name);
    deps.log.warn({ engine: engine.name }, 'not offering this engine again until a restart');
  }
  return run;
}

/** What the runner counted of the agent's run, for the job's result. */
export function countsOf({ permissions, usage }: AgentCounts): AgentCounts {
  return { permissions, ...(usage === undefined ? {} : { usage }) };
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** How the run ends if its change holds a key of its engine's, which must not be pushed. */
async function refusedForKey(
  deps: Pick<AgentJobDeps, 'git' | 'log'>,
  engine: StartableEngine,
  redactor: Redactor,
  checkout: RunCheckout,
  commit: CommitId,
  signal: AbortSignal,
): Promise<StageJobResult | undefined> {
  const search = await findKeyInChange(deps.git, checkout, commit, engine.keys, signal);
  switch (search.kind) {
    case 'none':
      return undefined;
    case 'too-large':
      return failedRun(
        'branch_too_large',
        'The run’s change is too large to be searched for the engine’s keys, so it was not pushed.',
      );
    case 'found': {
      // The name of a file may hold the key too.
      const path = redactor.redact(cleanOutput(search.path)).slice(0, 500);
      deps.log.warn(
        { engine: engine.name, variable: search.variable, path },
        'a change holds the value of an engine’s variable, so it was not pushed',
      );
      return failedRun(
        'secret_in_change',
        `The change holds a key that the engine was given, in ${path}. Nothing was pushed.`,
      );
    }
  }
}

/**
 * Puts the workspace's files back to the job's commit, for a second run of its tests. If that cannot
 * be done, such as for a file that will not go away, the first run's answer stands.
 */
async function restored(
  deps: Pick<AgentJobDeps, 'git' | 'log'>,
  checkout: RunCheckout,
  /** Makes the workspace anew instead, when the project has a setup command. */
  setupAgain: (() => Promise<PreparedWorkspace>) | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    if (setupAgain !== undefined) {
      const { kind } = await setupAgain();
      if (kind === 'failed') {
        deps.log.warn({}, 'the setup failed this time, so the tests are not run again');
      }
      return kind === 'ready';
    }
    await removeNestedGit(checkout.path);
    await restoreFiles(deps.git, checkout, signal);
    return true;
  } catch (error) {
    deps.log.warn({ err: error }, 'could not clean the workspace, so the tests are not run again');
    return false;
  }
}

/** Pushes the run's branch, whose tip is `commit`; answers how the run ends if it cannot go on. */
async function pushWork(
  deps: AgentJobDeps,
  job: ClaimedJob,
  checkout: RunCheckout,
  commit: CommitId,
  signal: AbortSignal,
): Promise<AgentJobResult | undefined> {
  const bundlePath = deps.bundlePathOf(job);
  let pushed: BranchPush;
  try {
    await bundleBranch(deps.git, checkout, bundlePath, signal);
    pushed = await deps.api.pushBranch(job, bundlePath, signal);
  } finally {
    await rm(bundlePath, { force: true });
  }
  switch (pushed.kind) {
    case 'lost':
    case 'revoked':
      return stopped;
    case 'too-large':
      return finished(
        failedRun('branch_too_large', 'The run’s branch is larger than the server accepts.'),
      );
    case 'refused':
      throw new Error(`The server refused the run’s branch: ${pushed.message}`);
    case 'pushed':
      if (pushed.commit !== commit) {
        throw new Error('The server answered another commit than the one the runner pushed.');
      }
      return undefined;
  }
}

export async function runAgentJob(
  deps: AgentJobDeps,
  job: ClaimedJob,
  workspace: AgentWorkspace,
  signal: AbortSignal,
): Promise<AgentJobResult> {
  if (job.ticketId === null) {
    throw new Error('A planner’s job was handed to a ticket’s run.');
  }
  const ticketId = job.ticketId;
  const engine = deps.engines.find(job.engine);
  if (engine === undefined) {
    return noSuchEngine(job);
  }
  const baseCommit = parseCommitId(job.baseCommit);
  if (!baseCommit.ok) {
    return finished(failedRun('invalid_job', 'The server sent a base commit that does not parse.'));
  }
  const checkout: RunCheckout = { ...workspace, baseCommit: baseCommit.value };
  const found = await stageAtBase(deps.git, checkout, job.stage, signal);
  if (!found.ok) {
    return finished(failedRun('stage_not_runnable', found.message));
  }
  const { setupCommand, testCommand } = found.stage;
  if ((testCommand ?? setupCommand) !== undefined && !deps.place.runsTests) {
    // Before the agent does any work. Another runner may have a sandbox, so it is worth retrying.
    return finished(
      failedRun(
        'engine_unavailable',
        'This runner has no sandbox, so it does not run the project’s setup or tests. Set CREWBOARD_RUNNER_SANDBOX on it.',
      ),
    );
  }
  const setupDeps = { ...deps, ...deps.setup, env: deps.tests.env };
  let setup: SetupRun | undefined;
  let setupMade: SetupMade = new Set();
  if (setupCommand !== undefined) {
    // Before the ticket's text or a token is here: the project's packages run code of their own.
    const { redact } = createRedactor('', engine.secrets);
    const prepared = await setUp(setupDeps, setupCommand, checkout, redact, signal);
    ({ setup } = prepared);
    if (prepared.kind === 'failed') {
      const message = setupFailureWords(setupDeps, prepared.setup, 'before the agent');
      return finished({ ...failedRun('setup_failed', message), setup });
    }
    ({ setupMade } = prepared);
  }
  const role = stageRole(found.stage) === 'qa' ? 'qa' : 'build';
  const ticket = await deps.api.ticketOf(job, signal);
  if (ticket.kind !== 'ticket') {
    return stopped;
  }
  const capability = await deps.api.capabilityOf(job, signal);
  if (capability.kind !== 'capability') {
    return stopped;
  }
  const redactor = createRedactor(capability.token, engine.secrets);

  const progress = createProgressRecorder({
    send: (entries) => deps.api.sendProgress(job, entries, signal),
    log: deps.log,
  });
  let agent;
  try {
    agent = await runEngine(deps, engine, {
      workspace: workspace.path,
      prompt: promptFor(
        ...([job.contract.instructions, ticket.ticket] as const),
        ...([newMarkerId(), setupCommand !== undefined] as const),
      ),
      permissions: job.contract.permissions,
      job: {
        ...{ stage: role, attempt: job.attempt },
        ...(role === 'qa' ? { changedFiles: await changedFiles(deps.git, checkout, signal) } : {}),
      },
      tools: { url: deps.toolsUrl, token: capability.token },
      limits: turnLimitsOf(job.limits, turnLimitMinutes(job.limits, found.stage.timeoutMinutes)),
      progress,
      signal,
    });
  } finally {
    await progress.close();
  }
  if (agent.kind === 'stopped' || signal.aborted) {
    return stopped;
  }
  const counts = countsOf(agent);
  /** The run's end, with what the runner counted of the agent's part in it. */
  const ended = (result: StageJobResult) =>
    finished({ ...result, ...counts, ...(setup === undefined ? {} : { setup }) });
  if (agent.kind === 'failed') {
    return ended(failedRun(agent.reason, agent.message));
  }

  const work = await commitWork(
    deps.git,
    checkout,
    runCommitMessage({ ...job, ticketId }, ticket.ticket),
    signal,
    setupMade,
  );
  if (work.kind === 'submodules') {
    const paths = redactor.redact(cleanOutput(work.paths.slice(0, 5).join(', '))).slice(0, 500);
    return ended(failedRun('agent_failed', `The agent added a submodule, or moved one: ${paths}.`));
  }
  if (work.kind === 'empty' && role !== 'qa') {
    return ended(failedRun('empty_change', 'The agent finished without changing any file.'));
  }

  let change: RunChange | null = null;
  if (work.kind === 'committed') {
    const refused = await refusedForKey(deps, engine, redactor, checkout, work.commit, signal);
    if (refused !== undefined) {
      return ended(refused);
    }
    // Pushed before the tests run, so a failed test's change is on the server to look at.
    const unpushed = await pushWork(deps, job, checkout, work.commit, signal);
    if (unpushed !== undefined) {
      return unpushed.kind === 'finished' ? ended(unpushed.result) : unpushed;
    }
    change = { commit: work.commit, diff: work.diff };
  }

  const setupAgain =
    setupCommand === undefined || testCommand === undefined
      ? undefined
      : () => setUpAnew(setupDeps, setupCommand, checkout, redactor.redact, signal);
  // On exactly what was pushed: a change of the dependencies counts, and leftovers do not.
  const again = await setupAgain?.();
  if (again?.kind === 'failed') {
    ({ setup } = again);
    const about =
      change === null
        ? 'unchanged work'
        : { lacksLockfile: await lacksLockfile(deps.git, checkout, change.commit, signal) };
    return ended({
      ...failedRun(
        change === null ? 'setup_failed' : 'setup_failed_on_change',
        setupFailureWords(setupDeps, again.setup, about),
      ),
      change,
    });
  }
  setup = again?.setup ?? setup;

  const runStageTests = () =>
    runTests(found.stage, {
      ...{ cwd: workspace.path, ...deps.tests, signal },
      ...{ start: deps.place.start, redact: redactor.redact },
    });
  let test = await runStageTests();
  let retried: Pick<StageJobResult, 'firstTest'> = {};
  // The same commit passed these tests when it was built, so one failure may be the tests' own.
  const mayBeFlaky = role === 'qa' && change === null && job.baseTestsPassed;
  if (
    mayBeFlaky &&
    (test.status === 'failed' || test.status === 'timed_out') &&
    !isAborted(signal) &&
    (await restored(deps, checkout, setupAgain, signal))
  ) {
    deps.log.info({ job_id: job.id }, 'the tests failed on work they had passed on; once more');
    retried = { firstTest: test };
    test = await runStageTests();
  }
  // Read again: the narrowing from the check above does not hold across awaits.
  if (isAborted(signal)) {
    return stopped;
  }
  switch (test.status) {
    case 'passed':
    case 'not_configured':
      return ended({ outcome: 'succeeded', change, test, ...retried });
    case 'failed':
      return ended({
        outcome: 'failed',
        reason: 'tests_failed',
        message:
          test.exitCode === null
            ? 'The test command did not run to an exit code.'
            : `The test command exited with code ${String(test.exitCode)}.`,
        change,
        test,
        ...retried,
      });
    case 'timed_out':
      return ended({
        outcome: 'failed',
        reason: 'tests_timed_out',
        message: `The test command ran longer than ${String(deps.tests.timeoutMs)} ms.`,
        change,
        test,
        ...retried,
      });
  }
}
