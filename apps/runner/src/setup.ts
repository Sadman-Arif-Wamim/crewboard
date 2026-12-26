// Runs a project's setup command (ADR 0054): what makes its workspace ready, such as `npm ci`. It runs
// before the agent, and again on exactly the run's commit before its tests. Packages run code of
// their own while they are installed, with a network, so setup gets no token and no key, and what an
// agent left in the workspace is gone before it starts.
import {
  isRefusedAddress,
  maxSetupOutputTailLength,
  type CommitId,
  type FailedSetup,
  type SetupRun,
  type TimedOutSetup,
} from '@crewboard/domain';
import { GitOutputTooLarge, maxRawDiffBytes, type Git } from '@crewboard/git';
import {
  ProgramNotStarted,
  runToEnd,
  type CompletedRun,
  type ProgramOptions,
  type StartProgram,
} from './programs.ts';
import type { RunCheckout } from './run-work.ts';
import type { ProgramPlace } from './sandbox/place.ts';
import { putFilesBack, settleSetup, type SetupMade } from './setup-files.ts';

/** The most a setup command may print. An endless one is stopped long before its time is up. */
const maxSetupOutputBytes = 64 * 1024 * 1024;
/** How much of it is read to keep its tail. */
const keptOutputBytes = 64 * 1024;

export interface SetupDeps {
  readonly git: Git;
  readonly place: ProgramPlace;
  /** The base variables a program gets there, and nothing of an engine's. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** The operator's registries. With none, setup still runs, but can download nothing. */
  readonly allowHosts: readonly string[];
}

/** Starts a program that is stopped once it has printed more than `maxBytes`. */
function boundedOutput(start: StartProgram, maxBytes: number): StartProgram {
  return (options: ProgramOptions) => {
    const program = start(options);
    let bytes = 0;
    const count = (chunk: Buffer) => {
      const before = bytes;
      bytes += chunk.length;
      if (before <= maxBytes && bytes > maxBytes) {
        void program.stop();
      }
    };
    program.stdout.on('data', count);
    program.stderr.on('data', count);
    return program;
  };
}

/**
 * Runs `command` in the workspace as it is. `redact` takes secrets out of all it reports. Throws if
 * `signal` aborts, or if the sandbox is gone.
 */
async function runSetup(
  deps: SetupDeps,
  command: readonly [string, ...string[]],
  cwd: string,
  redact: (text: string) => string,
  signal: AbortSignal,
): Promise<SetupRun> {
  const surroundings = await deps.place.openSetup(deps.allowHosts);
  let run: CompletedRun;
  try {
    run = await runToEnd({
      ...{ command, cwd, redact, signal, timeoutMs: deps.timeoutMs },
      env: { ...deps.env, ...surroundings.env },
      start: boundedOutput(deps.place.start, maxSetupOutputBytes),
      maxOutputBytes: keptOutputBytes,
      maxOutputChars: maxSetupOutputTailLength,
    });
  } catch (error) {
    if (!(error instanceof ProgramNotStarted)) {
      throw error;
    }
    const outputTail = redact(error.message).slice(-maxSetupOutputTailLength);
    return { status: 'failed', exitCode: null, durationMs: 0, outputTail, refusedAddresses: [] };
  } finally {
    await surroundings.close();
  }
  const { durationMs, outputTail } = run;
  if (run.kind === 'exited' && run.exitCode === 0) {
    return { status: 'passed', durationMs };
  }
  // Read after it closed, so none is missed. Code can put a secret into a host's name too.
  const refusedAddresses = surroundings
    .refusedAddresses()
    .filter((address) => isRefusedAddress(address) && redact(address) === address);
  const ended = { durationMs, outputTail, refusedAddresses };
  return run.kind === 'timed-out'
    ? { status: 'timed_out', ...ended }
    : { status: 'failed', exitCode: run.exitCode, ...ended };
}

export type PreparedWorkspace =
  | { readonly kind: 'ready'; readonly setup: SetupRun; readonly setupMade: SetupMade }
  | { readonly kind: 'failed'; readonly setup: FailedSetup | TimedOutSetup };

/** Sets up the workspace a job was just given, and puts every tracked file back. */
export async function setUp(
  deps: SetupDeps,
  command: readonly [string, ...string[]],
  checkout: RunCheckout,
  redact: (text: string) => string,
  signal: AbortSignal,
): Promise<PreparedWorkspace> {
  const setup = await runSetup(deps, command, checkout.path, redact, signal);
  return setup.status === 'passed'
    ? { kind: 'ready', setup, setupMade: await settleSetup(deps.git, checkout, signal) }
    : { kind: 'failed', setup };
}

/**
 * Makes the workspace anew at the run's commit, and sets it up again: nothing is in it that the
 * agent or an earlier run of the tests left, ignored files too.
 */
export async function setUpAnew(
  deps: SetupDeps,
  command: readonly [string, ...string[]],
  checkout: RunCheckout,
  redact: (text: string) => string,
  signal: AbortSignal,
): Promise<PreparedWorkspace> {
  await deps.place.emptyWorkspace(checkout.path, signal);
  await putFilesBack(deps.git, checkout, signal);
  return setUp(deps, command, checkout, redact, signal);
}

const lockfiles = new Set([
  ...['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml'],
  ...['yarn.lock', 'bun.lock', 'bun.lockb'],
]);

/** Whether the run's commit edits a package.json and no lockfile, as a new dependency would. */
export async function lacksLockfile(
  git: Git,
  checkout: RunCheckout,
  commit: CommitId,
  signal: AbortSignal,
): Promise<boolean> {
  let printed: string;
  try {
    printed = await git.run(
      ['diff', '--name-only', '-z', '--no-renames', checkout.baseCommit, commit],
      { signal, env: { GIT_DIR: checkout.gitDir }, maxOutputBytes: maxRawDiffBytes },
    );
  } catch (error) {
    if (error instanceof GitOutputTooLarge) {
      return false;
    }
    throw error;
  }
  const names = new Set(printed.split('\0').map((path) => path.slice(path.lastIndexOf('/') + 1)));
  return names.has('package.json') && ![...lockfiles].some((name) => names.has(name));
}

function endWords(setup: FailedSetup | TimedOutSetup, timeoutMs: number): string {
  if (setup.status === 'timed_out') {
    return `ran longer than ${String(timeoutMs)} ms`;
  }
  return setup.exitCode === null
    ? 'did not run to an exit code'
    : `exited with code ${String(setup.exitCode)}`;
}

/** Why the run ended, for the person and for the next attempt's agent, who both read it. */
export function setupFailureWords(
  deps: Pick<SetupDeps, 'place' | 'allowHosts' | 'timeoutMs'>,
  setup: FailedSetup | TimedOutSetup,
  about: 'before the agent' | 'unchanged work' | { readonly lacksLockfile: boolean },
): string {
  const ended = endWords(setup, deps.timeoutMs);
  const where =
    about === 'before the agent'
      ? 'so the agent was not started'
      : about === 'unchanged work'
        ? 'so the tests were not run. The run changed no file'
        : 'on this change, so its tests were not run';
  return [
    `The setup command ${ended}, ${where}.`,
    ...(typeof about === 'object' && about.lacksLockfile
      ? [
          'The change edits a package.json and no lockfile. Agents can’t reach a registry, so they can’t add a dependency. Do the work without a new one. If it needs one, a person must first add the dependency and its lockfile to main.',
        ]
      : []),
    ...(deps.place.isContained && deps.allowHosts.length === 0
      ? [
          'This runner lists no registries, so setup could download nothing. List them as setup.allow_hosts in the file that CREWBOARD_RUNNER_CONFIG_FILE names.',
        ]
      : []),
  ].join(' ');
}
