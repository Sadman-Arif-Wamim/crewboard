// What the runner does with an agent's work (P1-26): commits the workspace under crewboard's own
// identity, measures the change against the job's base commit, bundles the run's branch for the
// server, and runs the stage's test command. git runs with the worktree's own git folder, which
// the runner recorded when it made the workspace, so a .git file the agent rewrote cannot point
// it anywhere else; and never with the host's configuration, hooks or signing (@crewboard/git).
import {
  maxTestOutputTailLength,
  parseCommitId,
  type CommitId,
  type DiffStats,
  type FailedRun,
  type RunFailureReason,
  type TestRun,
} from '@crewboard/domain';
import {
  changedGitlinks,
  GitFailed,
  maxRawDiffBytes,
  rawDiffArguments,
  type Git,
} from '@crewboard/git';
import {
  defaultPipeline,
  parsePipelineFile,
  pipelineSpecPath,
  type AgentStage,
  type PipelineSpec,
} from '@crewboard/pipeline-spec';
import { ProgramNotStarted, runToEnd, type StartProgram } from './programs.ts';
import { stageWithoutSetup, type SetupMade } from './setup-files.ts';

/** A job's checkout as the runner commits it. */
export interface RunCheckout {
  /** The folder the agent worked in. */
  readonly path: string;
  /** The worktree's own git folder, recorded before the agent ran. */
  readonly gitDir: string;
  /** The run's branch, `crewboard/<ticket>/<run>`. */
  readonly branch: string;
  readonly baseCommit: CommitId;
  /** The commit to read the pipeline at, which no agent's work has changed. */
  readonly pipelineCommit: CommitId;
}

/** A failed run that got no change and no test, such as one whose agent never finished. */
export function failedRun(reason: RunFailureReason, message: string): FailedRun {
  return { outcome: 'failed', reason, message, change: null, test: null };
}

/** How much of a test command's output is read to keep its tail. */
const testOutputBytes = 64 * 1024;

function inCheckout(checkout: RunCheckout) {
  return { GIT_DIR: checkout.gitDir, GIT_WORK_TREE: checkout.path };
}

/** What makes a project ready that has no pipeline file and locks its dependencies with npm. */
const npmLockfile = 'package-lock.json';
const npmSetup = ['npm', 'ci'] as const;

/** Whether the commit the pipeline is read at has this file. */
async function hasFile(
  git: Git,
  checkout: RunCheckout,
  path: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await git.run(['cat-file', '-e', `${checkout.pipelineCommit}:${path}`], {
      signal,
      env: inCheckout(checkout),
    });
    return true;
  } catch (error) {
    if (error instanceof GitFailed) {
      return false;
    }
    throw error;
  }
}

/**
 * The job's stage as the ticket's pipeline has it, or why it cannot run here. The default pipeline
 * runs npm's tests, so with it a project that has npm's lockfile is set up with `npm ci`.
 */
export async function stageAtBase(
  git: Git,
  checkout: RunCheckout,
  stageName: string,
  signal: AbortSignal,
): Promise<
  | { readonly ok: true; readonly stage: AgentStage }
  | { readonly ok: false; readonly message: string }
> {
  let pipeline: PipelineSpec = defaultPipeline;
  let text: string | undefined;
  try {
    text = await git.run(['show', `${checkout.pipelineCommit}:${pipelineSpecPath}`], {
      signal,
      env: inCheckout(checkout),
    });
  } catch (error) {
    // No pipeline file at that commit: the project uses the default pipeline.
    if (!(error instanceof GitFailed)) {
      throw error;
    }
  }
  if (text !== undefined) {
    const parsed = parsePipelineFile(text);
    if (!parsed.ok) {
      return { ok: false, message: `${pipelineSpecPath} at the ticket’s base commit is invalid.` };
    }
    pipeline = parsed.value;
  }
  const stage = pipeline.stages.find((candidate) => candidate.name === stageName);
  if (stage?.kind !== 'agent') {
    return { ok: false, message: `The pipeline has no agent stage named ${stageName}.` };
  }
  if (text === undefined && (await hasFile(git, checkout, npmLockfile, signal))) {
    return { ok: true, stage: { ...stage, setupCommand: npmSetup } };
  }
  return { ok: true, stage };
}

/** Sums `git diff --numstat` lines; a binary file counts as changed, with no lines. */
export function diffStatsOf(numstat: string): DiffStats {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of numstat.split('\n')) {
    const [added, removed] = line.split('\t');
    if (added === undefined || removed === undefined || line === '') {
      continue;
    }
    filesChanged += 1;
    insertions += added === '-' ? 0 : Number(added);
    deletions += removed === '-' ? 0 : Number(removed);
  }
  return { filesChanged, insertions, deletions };
}

export type CommittedWork =
  | { readonly kind: 'empty' }
  /** The work adds or moves submodules, at these paths, which no run may (ADR 0045). */
  | { readonly kind: 'submodules'; readonly paths: readonly string[] }
  | { readonly kind: 'committed'; readonly commit: CommitId; readonly diff: DiffStats };

/**
 * Commits everything in the workspace on the run's branch, as crewboard, but not what setup made.
 * Answers `empty` when the agent changed nothing else, or only what .gitignore leaves out. Nested repositories must be gone from
 * the workspace first (nested-git.ts): `git add` would run what their configuration names.
 */
export async function commitWork(
  git: Git,
  checkout: RunCheckout,
  message: string,
  signal: AbortSignal,
  setupMade: SetupMade = new Set(),
): Promise<CommittedWork> {
  const env = inCheckout(checkout);
  if (setupMade.size === 0) {
    await git.run(['add', '--all'], { signal, env, cwd: checkout.path });
  } else {
    await stageWithoutSetup(git, checkout, setupMade, signal);
  }
  const staged = await git.run(['diff', '--cached', ...rawDiffArguments], {
    signal,
    env,
    maxOutputBytes: maxRawDiffBytes,
  });
  if (staged === '') {
    return { kind: 'empty' };
  }
  const submodules = changedGitlinks(staged);
  if (submodules.length > 0) {
    return { kind: 'submodules', paths: submodules };
  }
  await git.run(['commit', '--quiet', '--no-verify', '-m', message], {
    signal,
    env,
    cwd: checkout.path,
  });
  const commit = parseCommitId((await git.run(['rev-parse', 'HEAD'], { signal, env })).trim());
  if (!commit.ok) {
    throw new Error('git answered a commit ID that does not parse.');
  }
  const numstat = await git.run(
    ['diff', '--numstat', '--no-renames', checkout.baseCommit, commit.value],
    { signal, env },
  );
  return { kind: 'committed', commit: commit.value, diff: diffStatsOf(numstat) };
}

/**
 * Makes the workspace what it was when the job began: the base commit's files and no others, also
 * none that .gitignore leaves out. Nested repositories must be gone from it first, as for
 * `commitWork`.
 */
export async function restoreFiles(
  git: Git,
  checkout: RunCheckout,
  signal: AbortSignal,
): Promise<void> {
  const options = { signal, env: inCheckout(checkout), cwd: checkout.path };
  await git.run(['reset', '--quiet', '--hard', checkout.baseCommit], options);
  await git.run(['clean', '--quiet', '-ffdx'], options);
}

/** The most files a QA agent is told of, and the most characters their names may take together. */
const maxToldFiles = 200;
const maxToldCharacters = 8 * 1024;

/** What the work a QA agent checks added or changed: the first names, and how many there are. */
export interface ChangedFiles {
  /** Relative to the project, with forward slashes. Whoever did the work chose them: untrusted. */
  readonly names: readonly string[];
  readonly total: number;
}

/** The files that differ between where the ticket's branch left `main` and the job's base commit. */
export async function changedFiles(
  git: Git,
  checkout: RunCheckout,
  signal: AbortSignal,
): Promise<ChangedFiles> {
  const printed = await git.run(
    [
      ...['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d'],
      ...[checkout.pipelineCommit, checkout.baseCommit],
    ],
    { signal, env: inCheckout(checkout), maxOutputBytes: maxRawDiffBytes },
  );
  const all = printed.split('\0').filter((name) => name !== '');
  let characters = 0;
  const names = all.slice(0, maxToldFiles).filter((name) => {
    characters += name.length;
    return characters <= maxToldCharacters;
  });
  return { names, total: all.length };
}

/** Writes a bundle of the run's branch, needing only the base commit, to `path`. */
export async function bundleBranch(
  git: Git,
  checkout: RunCheckout,
  path: string,
  signal: AbortSignal,
): Promise<void> {
  await git.run(
    [
      'bundle',
      'create',
      '--quiet',
      path,
      `refs/heads/${checkout.branch}`,
      `^${checkout.baseCommit}`,
    ],
    { signal, env: inCheckout(checkout) },
  );
}

/**
 * Runs the stage's test command in the workspace, without a shell, with the test environment and
 * a timeout. It runs code the agent wrote, so `start` is the sandbox's, unless the operator chose to
 * do without one (ADR 0045).
 */
export async function runTests(
  stage: Pick<AgentStage, 'testCommand'>,
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    /** Takes secrets out of the output: the code may print what the agent left in a file. */
    readonly redact: (text: string) => string;
    readonly signal: AbortSignal;
    readonly start?: StartProgram;
  },
): Promise<TestRun> {
  if (stage.testCommand === undefined) {
    return { status: 'not_configured' };
  }
  let run;
  try {
    run = await runToEnd({
      command: stage.testCommand,
      ...options,
      maxOutputBytes: testOutputBytes,
      maxOutputChars: maxTestOutputTailLength,
    });
  } catch (error) {
    if (error instanceof ProgramNotStarted) {
      // A command that cannot start is a failed test, and its output says why.
      return {
        ...{ status: 'failed', exitCode: null, durationMs: 0 },
        outputTail: options.redact(error.message),
      };
    }
    throw error;
  }
  if (run.kind === 'timed-out') {
    return { status: 'timed_out', durationMs: run.durationMs, outputTail: run.outputTail };
  }
  return run.exitCode === 0
    ? { status: 'passed', durationMs: run.durationMs, outputTail: run.outputTail }
    : {
        status: 'failed',
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        outputTail: run.outputTail,
      };
}
