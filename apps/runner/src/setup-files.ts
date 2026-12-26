// Keeps what a project's setup command made out of the run's change (ADR 0054), whatever .gitignore
// says of it. Right after setup, while no agent has touched the workspace, the runner puts tracked
// files back and notes every path that is left over. The change is then staged by name, without
// those paths. Names are handled as bytes, since a file's name need not be text.
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
 * The names `git ls-files -z` prints that `keep` wants. Read as they come: an installed project has
 * hundreds of thousands of files, and only the few that are kept take memory.
 */
async function listed(
  git: Git,
  checkout: Checkout,
  args: readonly string[],
  keep: (name: string) => boolean,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const names = new Set<string>();
  let bytes = 0;
  let rest = '';
  await git.run(['ls-files', '-z', ...args], {
    ...optionsIn(checkout, signal),
    onOutput: (chunk) => {
      const parts = (rest + chunk.toString('latin1')).split('\0');
      rest = parts.pop() ?? '';
      for (const name of parts) {
        if (keep(name) && !names.has(name)) {
          names.add(name);
          bytes += name.length + 1;
        }
      }
      return bytes <= maxRawDiffBytes;
    },
  });
  if (bytes > maxRawDiffBytes) {
    throw new GitOutputTooLarge('ls-files', maxRawDiffBytes);
  }
  return names;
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
  const args = ['--others', '--directory'];
  const names = await listed(git, checkout, args, () => true, signal);
  return new Set(Array.from(names, (name) => name.replace(/\/$/, '')));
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
 * setup made. git reads the names from a file and takes each as it is: a file may be called `*`, or
 * `:(exclude)src`, which git would otherwise obey without a word.
 */
export async function stageWithoutSetup(
  git: Git,
  checkout: Checkout,
  setupMade: SetupMade,
  signal: AbortSignal,
): Promise<void> {
  const changed = await listed(
    ...([git, checkout] as const),
    ['--modified', '--deleted', '--others', '--exclude-standard'],
    (name) => !isMadeBySetup(name, setupMade),
    signal,
  );
  if (changed.size === 0) {
    return;
  }
  // In the worktree's own git folder, which nothing that ran in the workspace can reach.
  const list = join(checkout.gitDir, 'crewboard-staged-names');
  try {
    await writeFile(list, Array.from(changed, (name) => `${name}\0`).join(''), 'latin1');
    await git.run(
      [
        ...['--literal-pathspecs', 'add', '--all'],
        ...[`--pathspec-from-file=${list}`, '--pathspec-file-nul'],
      ],
      optionsIn(checkout, signal),
    );
  } finally {
    await rm(list, { force: true });
  }
}
