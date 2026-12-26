// Keeps what a project's setup command made out of the run's change (ADR 0054), whatever .gitignore
// says of it. Right after setup, while no agent has touched the workspace, the runner puts tracked
// files back and notes every path that is left over. The change is then staged by name, without
// those paths. Names are handled as bytes, since a file's name need not be text.
import { GitOutputTooLarge, maxRawDiffBytes, type Git, type GitRunOptions } from '@crewboard/git';
import { removeNestedGit } from './nested-git.ts';

/** A checkout's folder and its worktree's own git folder, which nothing in the workspace names. */
interface Checkout {
  readonly path: string;
  readonly gitDir: string;
}

/**
 * The paths setup made, relative to the workspace, one character for each byte. A folder with
 * nothing tracked in it stands for all it holds, also what a program writes there later.
 */
export type SetupMade = ReadonlySet<string>;

function optionsIn(checkout: Checkout, signal: AbortSignal): GitRunOptions {
  const env = { GIT_DIR: checkout.gitDir, GIT_WORK_TREE: checkout.path };
  return { signal, env, cwd: checkout.path };
}

/**
 * Hands `take` each value of what a git command prints with `-z`, as it is printed: an installed
 * project has hundreds of thousands of files, and only what is kept takes memory. `take` answers how
 * many bytes it kept.
 */
async function eachPrinted(
  git: Git,
  checkout: Checkout,
  args: readonly string[],
  take: (value: string) => number,
  signal: AbortSignal,
): Promise<void> {
  let bytes = 0;
  let rest = '';
  await git.run(args, {
    ...optionsIn(checkout, signal),
    onOutput: (chunk) => {
      const values = (rest + chunk.toString('latin1')).split('\0');
      rest = values.pop() ?? '';
      for (const value of values) {
        bytes += take(value);
      }
      return bytes <= maxRawDiffBytes;
    },
  });
  if (bytes > maxRawDiffBytes) {
    throw new GitOutputTooLarge(args[0] ?? '', maxRawDiffBytes);
  }
}

/** Puts every tracked file back to the run's branch, also in a workspace that was emptied. */
export async function putFilesBack(
  git: Git,
  checkout: Checkout,
  signal: AbortSignal,
): Promise<void> {
  await git.run(['reset', '--quiet', '--hard', 'HEAD'], optionsIn(checkout, signal));
}

/**
 * Puts tracked files back after setup, so that any difference from here on is the agent's, and
 * answers what setup made. Run it before the agent, once every process of setup's is dead.
 */
export async function settleSetup(
  git: Git,
  checkout: Checkout,
  signal: AbortSignal,
): Promise<SetupMade> {
  // git would run what a nested repository's own configuration names (nested-git.ts).
  await removeNestedGit(checkout.path);
  await putFilesBack(git, checkout, signal);
  // Ignored files too: what is ignored may change with the agent's work.
  const made = new Set<string>();
  const keep = (name: string) => {
    made.add(name.replace(/\/$/, ''));
    return name.length + 1;
  };
  await eachPrinted(git, checkout, ['ls-files', '-z', '--others', '--directory'], keep, signal);
  return made;
}

function isMadeBySetup(name: string, setupMade: SetupMade): boolean {
  if (setupMade.has(name)) {
    return true;
  }
  for (let at = name.indexOf('/'); at !== -1; at = name.indexOf('/', at + 1)) {
    if (setupMade.has(name.slice(0, at))) {
      return true;
    }
  }
  return false;
}

/**
 * Stages everything that differs from the run's branch, as `git add --all` would, but nothing that
 * setup made. The index is told each name directly, not through `git add`, which reads some names
 * as patterns, refuses files whose folder became a link, and is slow with thousands of names.
 */
export async function stageWithoutSetup(
  git: Git,
  checkout: Checkout,
  setupMade: SetupMade,
  signal: AbortSignal,
): Promise<void> {
  const gone: string[] = [];
  const present: string[] = [];
  const keepIn = (names: string[], name: string) => {
    if (isMadeBySetup(name, setupMade)) {
      return 0;
    }
    names.push(name);
    return name.length + 1;
  };
  // What `git add` asks too: a letter and then a name. A file whose folder is a link now is gone.
  let letter: string | undefined;
  const tracked = ['diff-files', '-z', '--name-status', '--no-renames'];
  const takeTracked = (value: string) => {
    if (letter === undefined) {
      letter = value;
      return 0;
    }
    const kept = keepIn(letter === 'D' ? gone : present, value);
    letter = undefined;
    return kept;
  };
  await eachPrinted(git, checkout, tracked, takeTracked, signal);
  const untracked = ['ls-files', '-z', '--others', '--exclude-standard'];
  await eachPrinted(git, checkout, untracked, (name) => keepIn(present, name), signal);

  const update = async (options: readonly string[], names: readonly string[]) => {
    if (names.length > 0) {
      const input = Buffer.from(names.map((name) => `${name}\0`).join(''), 'latin1');
      const args = ['update-index', ...options, '-z', '--stdin'];
      await git.run(args, { ...optionsIn(checkout, signal), input });
    }
  };
  // First, so a file can take the place of a folder, and a folder that of a file.
  await update(['--force-remove'], gone);
  await update(['--add', '--replace'], present);
}
