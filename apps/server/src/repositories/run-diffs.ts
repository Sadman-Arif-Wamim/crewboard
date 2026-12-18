// Computes the change a person reviews (ADR 0036): what the work's commit changed since its base,
// where the work left `main`. The diff is untrusted text from an agent's work, so git runs with
// a cap on what it may print and a timeout, takes one of the server's git slots, and nothing it
// prints is ever treated as anything but text.
import type { CommitId } from '@crewboard/domain';
import { GitFailed, GitOutputTooLarge, repositoryPath, type Git } from '@crewboard/git';
import type { OrgId, ProjectId } from '@crewboard/kernel';
import {
  pairFiles,
  parseNumstat,
  splitPatch,
  type DiffFile,
  type DiffFileStat,
} from './diff-parse.ts';
import type { GitSlots } from './git-slots.ts';

/** How long a refused diff should wait before trying again. */
export const diffRetryAfterSeconds = 5;

/** The most a file list may print, whatever the diff's own cap: a path per file, and two counts. */
const maxStatBytes = 1024 * 1024;

export interface DiffLimits {
  /** The most the patch may hold, in bytes; a larger diff is answered with statistics only. */
  readonly maxBytes: number;
  /** How long git may take for one diff, its statistics and patch together. */
  readonly timeoutMs: number;
}

export interface DiffRequest {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  /** Where the work left `main`. */
  readonly baseCommit: CommitId;
  /** The commit the person reviews. */
  readonly commit: CommitId;
}

export type RunDiff =
  /** Every changed file, with its part of the patch. */
  | { readonly kind: 'diff'; readonly files: readonly DiffFile[] }
  /**
   * The patch is larger than the server shows. `files` lists what changed, without lines; it is
   * empty when even the list is too large.
   */
  | { readonly kind: 'too-large'; readonly files: readonly DiffFileStat[] }
  /** The server is already running as much git as it may. */
  | { readonly kind: 'busy' }
  /** A commit is not in the project's repository. */
  | { readonly kind: 'commit-unavailable' }
  /** git ran past the diff's timeout and was stopped. */
  | { readonly kind: 'timed-out' };

export interface RunDiffer {
  diff(request: DiffRequest, signal: AbortSignal): Promise<RunDiff>;
}

export interface DifferDeps {
  readonly git: Git;
  readonly reposDir: string;
  readonly limits: DiffLimits;
  /** The server's git slots, shared with bundles and runs' branches. */
  readonly slots: GitSlots;
  /** Aborts after the given time. Tests pass one they abort themselves. */
  readonly timeoutSignal?: (timeoutMs: number) => AbortSignal;
}

/**
 * The same options for the statistics and the patch, so both list the same files in the same
 * order: no colour, no external diff program and no text conversion a repository's attributes or
 * configuration could ask for, and renames found.
 */
const diffOptions = ['--no-color', '--no-ext-diff', '--no-textconv', '-M'] as const;

async function hasCommits(
  git: Git,
  gitDir: string,
  commits: readonly CommitId[],
  signal: AbortSignal,
): Promise<boolean> {
  try {
    for (const commit of commits) {
      await git.run([`--git-dir=${gitDir}`, 'cat-file', '-e', `${commit}^{commit}`], { signal });
    }
    return true;
  } catch (error) {
    if (error instanceof GitFailed) {
      return false;
    }
    throw error;
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

export function createRunDiffer(deps: DifferDeps): RunDiffer {
  const timeoutSignal = deps.timeoutSignal ?? ((timeoutMs) => AbortSignal.timeout(timeoutMs));

  return {
    diff: async (request, signal) => {
      const release = deps.slots.tryAcquire();
      if (release === undefined) {
        return { kind: 'busy' };
      }
      const timeout = timeoutSignal(deps.limits.timeoutMs);
      const stopped = AbortSignal.any([signal, timeout]);
      try {
        const gitDir = repositoryPath(deps.reposDir, request.orgId, request.projectId);
        const { baseCommit, commit } = request;
        if (!(await hasCommits(deps.git, gitDir, [baseCommit, commit], stopped))) {
          return { kind: 'commit-unavailable' };
        }
        const diff = [`--git-dir=${gitDir}`, 'diff', ...diffOptions];
        const range = [baseCommit, commit, '--'];
        let stats: readonly DiffFileStat[];
        try {
          stats = parseNumstat(
            await deps.git.run([...diff, '--numstat', '-z', ...range], {
              signal: stopped,
              maxOutputBytes: maxStatBytes,
            }),
          );
        } catch (error) {
          if (error instanceof GitOutputTooLarge) {
            return { kind: 'too-large', files: [] };
          }
          throw error;
        }
        try {
          const patch = await deps.git.run([...diff, '--patch', ...range], {
            signal: stopped,
            maxOutputBytes: deps.limits.maxBytes,
          });
          return { kind: 'diff', files: pairFiles(stats, splitPatch(patch)) };
        } catch (error) {
          if (error instanceof GitOutputTooLarge) {
            return { kind: 'too-large', files: stats };
          }
          throw error;
        }
      } catch (error) {
        if (!signal.aborted && (timeout.aborted || isTimeout(error))) {
          return { kind: 'timed-out' };
        }
        throw error;
      } finally {
        release();
      }
    },
  };
}
