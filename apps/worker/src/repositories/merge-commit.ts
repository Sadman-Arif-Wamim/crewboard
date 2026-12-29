// Merging approved work into a project's `main` (ADR 0035). The repository is bare, so git merges
// without a working tree: `merge-tree` writes the merged files as objects, `commit-tree` makes the
// commit, and `update-ref` moves `main` to it only if `main` still is the commit that was merged
// with. Until that last step nothing that anyone can see has changed.
//
// The caller holds the repository's lock. The compare-and-swap does not rely on it: whatever else
// moves `main`, its change is never overwritten.
import { maxConflictSummaryLength, type MergeOutcome, type MergeWork } from '@crewboard/app';
import {
  commitSubject,
  parseCommitId,
  runTrailer,
  ticketTrailer,
  type CommitId,
} from '@crewboard/domain';
import { GitFailed, repositoryPath, type Git } from '@crewboard/git';

const mainRef = 'refs/heads/main';

/**
 * The repository does not hold the commit a person approved. Nothing brings it back, so trying again
 * is no use.
 */
export class ApprovedCommitMissing extends Error {
  override readonly name = 'ApprovedCommitMissing';

  constructor() {
    super('The project’s repository does not hold the approved commit.');
  }
}

/** The app's `MainBranch` port, over the projects' bare repositories. */
export interface ProjectMain {
  merge(work: MergeWork, signal: AbortSignal): Promise<MergeOutcome>;
  findMerge(work: MergeWork, signal: AbortSignal): Promise<CommitId | undefined>;
}

function commitId(printed: string): CommitId {
  const commit = parseCommitId(printed.trim());
  if (!commit.ok) {
    throw new Error('git printed something other than a commit ID.');
  }
  return commit.value;
}

/** Drops what a terminal or Postgres would not take as text, but keeps lines apart. */
function plainText(text: string): string {
  return text.replaceAll(/[^\P{Cc}\n]/gu, '');
}

/**
 * What conflicted, for the next build's agent. `printed` is `merge-tree`'s answer to a conflict: the
 * merged tree's ID, the files in conflict, an empty line, then git's messages about them.
 */
function conflictSummary(printed: string): string {
  const [listed = '', ...messages] = printed.split('\n\n');
  const files = listed.split('\n').slice(1);
  const summary = [
    'This ticket’s work was approved, but main has changed since it was built and the two conflict.',
    'The workspace now holds the current main, without that work: do it again on top of it.',
    '',
    'Files in conflict:',
    ...files.map((file) => `- ${file}`),
    '',
    messages.join('\n\n').trim(),
  ].join('\n');
  return plainText(summary).trim().slice(0, maxConflictSummaryLength);
}

export function projectMain(deps: { readonly git: Git; readonly reposDir: string }): ProjectMain {
  /** Runs git in the repository of the work's project. */
  const inRepository = (work: MergeWork, signal: AbortSignal) => {
    const gitDir = repositoryPath(deps.reposDir, work.orgId, work.projectId);
    return (...args: readonly string[]) =>
      deps.git.run([`--git-dir=${gitDir}`, ...args], { signal });
  };
  type Run = ReturnType<typeof inRepository>;

  const holds = async (run: Run, commit: CommitId): Promise<boolean> => {
    try {
      await run('rev-parse', '--verify', '--quiet', `${commit}^{commit}`);
      return true;
    } catch (error) {
      if (error instanceof GitFailed && error.exitCode === 1) {
        return false;
      }
      throw error;
    }
  };
  const mainOf = async (run: Run): Promise<CommitId> =>
    commitId(await run('rev-parse', '--verify', `${mainRef}^{commit}`));

  /**
   * The merge commit on `main` whose second parent is the work, made for the same run: its trailer
   * says which, whatever its subject.
   */
  const mergeOf = async (
    run: Run,
    work: MergeWork,
    main: CommitId,
  ): Promise<CommitId | undefined> => {
    const format = `--format=%H %P %(trailers:key=${runTrailer},valueonly,separator=%x2C)`;
    const merges = await run(
      ...['log', '--first-parent', '--merges', format, main, `^${work.commit}`, '--'],
    );
    for (const line of merges.split('\n')) {
      const [merge = '', , second, runId] = line.split(' ');
      if (second === work.commit && runId === work.runId) {
        return commitId(merge);
      }
    }
    return undefined;
  };

  /** The merged files' tree, or what conflicted. */
  const mergeTrees = async (run: Run, work: MergeWork, main: CommitId) => {
    try {
      const tree = await run('merge-tree', '--write-tree', '--name-only', main, work.commit);
      return { tree: tree.trim() };
    } catch (error) {
      if (error instanceof GitFailed && error.exitCode === 1) {
        return { summary: conflictSummary(error.stdout) };
      }
      throw error;
    }
  };

  return {
    merge: async (work, signal) => {
      const run = inRepository(work, signal);
      if (!(await holds(run, work.commit))) {
        throw new ApprovedCommitMissing();
      }
      const main = await mainOf(run);
      // An earlier attempt moved `main`, then lost its transaction: that merge is this one.
      const earlier = await mergeOf(run, work, main);
      if (earlier !== undefined) {
        return { kind: 'merged', mergeCommit: earlier };
      }
      const merged = await mergeTrees(run, work, main);
      if (merged.summary !== undefined) {
        return { kind: 'conflicted', mainCommit: main, summary: merged.summary };
      }
      // Always two parents, even where `main` could move straight to the work: one merge a ticket.
      // The subject names the ticket in a person's or an agent's words, cleaned and on one line, and
      // the trailers come last, where git looks for them (ADR 0057).
      const mergeCommit = commitId(
        await run(
          ...['commit-tree', merged.tree, '-p', main, '-p', work.commit],
          ...['-m', commitSubject(work.ticketName.key, work.ticketName.title)],
          ...['-m', `${ticketTrailer}: ${work.ticketId}\n${runTrailer}: ${work.runId}`],
        ),
      );
      await run(
        ...['update-ref', '-m', `crewboard: merge run ${work.runId}`],
        ...[mainRef, mergeCommit, main],
      );
      return { kind: 'merged', mergeCommit };
    },

    findMerge: async (work, signal) => {
      const run = inRepository(work, signal);
      // `main` holds every object it reaches, so a commit that is missing was never merged.
      return (await holds(run, work.commit)) ? mergeOf(run, work, await mainOf(run)) : undefined;
    },
  };
}
