// Each claimed job runs in a git worktree of its own, so agents working in parallel never see
// each other's changes. The runner keeps one bare cache repository per project, fetched from the
// bundles the server hands out (ADR 0028), and adds a worktree for each job at the job's base
// commit, on the run's branch. The bundle of a job that continues from an earlier run of its ticket
// also holds that run's branch (ADR 0033). Every path and branch name is built from parsed IDs and the parsed
// base commit; nothing a ticket says ever reaches git, which runs through execFile with an
// argument array (@crewboard/git).
//
// With a sandbox (ADR 0045) there is one place for a workspace, the folder both containers mount,
// and one job at a time in it. The sandbox empties it, not the runner: what an agent leaves behind,
// such as folders thousands deep or closed to their owner, is then the sandbox's to deal with.
import { access, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { GitFailed, pathInside, repositoryPath, type Git } from '@crewboard/git';
import type { BriefId, OrgId, ProjectId, RunId, StageJobId, TicketId } from '@crewboard/kernel';

/** What a workspace is made from: a claimed job's IDs and base commit, all parsed. */
export interface WorkspaceJob {
  readonly id: StageJobId;
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  /** The job's ticket, or the brief a planner's job plans (ADR 0037). */
  readonly subjectId: TicketId | BriefId;
  readonly runId: RunId;
  readonly baseCommit: CommitId;
  /** The ticket's earlier run whose branch holds `baseCommit`; null when `main` does. */
  readonly baseRunId: RunId | null;
}

/** A job's checkout: the folder the agent works in, on the run's branch. */
export interface Workspace {
  readonly path: string;
  readonly branch: string;
  /**
   * The worktree's own git folder, inside the cache, read before the agent runs. The runner
   * commits through it rather than the workspace's .git file, which the agent could rewrite.
   */
  readonly gitDir: string;
  /**
   * The commit to read the pipeline at: the one on `main` the ticket's work started from. An
   * earlier run's agent may have changed the pipeline file after it, and must not choose its own
   * tests.
   */
  readonly pipelineCommit: CommitId;
}

/** What a sweep at startup removed. */
export interface SweepReport {
  readonly workspaces: number;
  readonly downloads: number;
  readonly branches: number;
}

export interface Workspaces {
  /** Where the job's bundle is downloaded to, before `create` fetches it. */
  downloadPath(job: WorkspaceJob): string;
  /**
   * Fetches the downloaded bundle into the project's cache repository, then checks out the job's
   * base commit in a worktree of its own, on the run's branch. A leftover workspace for the job
   * is replaced.
   */
  create(job: WorkspaceJob, signal: AbortSignal): Promise<Workspace>;
  /** Removes the job's worktree, its branch and its download. Safe to call more than once. */
  remove(job: WorkspaceJob, signal: AbortSignal): Promise<void>;
  /**
   * At startup, before any job: removes every workspace and download a previous run left, and
   * every run branch, which only a workspace uses.
   */
  sweep(signal: AbortSignal): Promise<SweepReport>;
}

/** The one folder the runner shares with its sandbox. */
export interface SharedWorkspace {
  readonly path: string;
  /** Removes everything in it, and fails if it cannot: no job starts beside an earlier one's files. */
  empty(signal: AbortSignal): Promise<void>;
}

/** The ref the cache keeps the project's `main` at, as the last bundle had it. */
const cachedMainRef = 'refs/crewboard/main';

/** The branch a run's work goes on: `crewboard/<ticket>/<run>`. */
export function runBranch(subjectId: TicketId | BriefId, runId: RunId): string {
  return `crewboard/${subjectId}/${runId}`;
}

/** A base commit missing from the bundle the server sent: the job cannot start. */
export class BaseCommitMissing extends Error {
  override readonly name = 'BaseCommitMissing';

  constructor() {
    super('The fetched repository does not hold the job’s base commit.');
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function entries(folder: string): Promise<readonly string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

export function createWorkspaces(deps: {
  readonly git: Git;
  readonly dataDir: string;
  /** Where every job works, one after another. Without it, each gets a folder in `dataDir`. */
  readonly shared?: SharedWorkspace;
}): Workspaces {
  const { git, shared } = deps;
  const repositoriesDir = join(deps.dataDir, 'repositories');
  const workspacesDir = join(deps.dataDir, 'workspaces');
  const downloadsDir = join(deps.dataDir, 'downloads');

  const cacheOf = (job: WorkspaceJob) => repositoryPath(repositoriesDir, job.orgId, job.projectId);
  const workspaceOf = (job: WorkspaceJob) => shared?.path ?? pathInside(workspacesDir, job.id);
  const downloadOf = (job: WorkspaceJob) => pathInside(downloadsDir, `${job.id}.bundle`);

  /** Makes the project's bare cache repository, unless it exists; whole or absent, as the worker does. */
  async function ensureCache(gitDir: string, signal: AbortSignal): Promise<void> {
    if (await exists(join(gitDir, 'HEAD'))) {
      return;
    }
    const scratchRoot = pathInside(repositoriesDir, '.tmp');
    await mkdir(scratchRoot, { recursive: true });
    const scratch = await mkdtemp(join(scratchRoot, 'init-'));
    try {
      await git.run(['init', '--bare', '--quiet', '--template=', scratch], { signal });
      // A run branch's ref sits deep in the cache, past Windows' 260-character path limit. Git for
      // Windows lifts the limit with core.longpaths; other platforms have no limit and ignore it.
      await git.run([`--git-dir=${scratch}`, 'config', 'core.longpaths', 'true'], { signal });
      await mkdir(dirname(gitDir), { recursive: true });
      await rename(scratch, gitDir);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async function removeWorktree(gitDir: string, path: string, signal: AbortSignal) {
    if (shared !== undefined) {
      await shared.empty(signal);
    } else if (await exists(gitDir)) {
      try {
        await git.run([`--git-dir=${gitDir}`, 'worktree', 'remove', '--force', path], { signal });
      } catch (error) {
        // Not a worktree of the cache, such as a folder a crash left half made.
        if (!(error instanceof GitFailed)) {
          throw error;
        }
      }
    }
    if (shared === undefined) {
      await rm(path, { recursive: true, force: true });
    }
    if (await exists(gitDir)) {
      await git.run([`--git-dir=${gitDir}`, 'worktree', 'prune'], { signal });
    }
  }

  async function deleteBranches(
    gitDir: string,
    branches: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    if (branches.length > 0) {
      await git.run([`--git-dir=${gitDir}`, 'branch', '--delete', '--force', ...branches], {
        signal,
      });
    }
  }

  async function runBranches(gitDir: string, signal: AbortSignal): Promise<readonly string[]> {
    const listed = await git.run(
      [
        `--git-dir=${gitDir}`,
        'for-each-ref',
        '--format=%(refname:lstrip=2)',
        'refs/heads/crewboard/',
      ],
      { signal },
    );
    return listed.split('\n').filter((branch) => branch !== '');
  }

  /** The commit on `main` that the work leading to `commit` started from. */
  async function startOnMain(
    gitDir: string,
    commit: CommitId,
    signal: AbortSignal,
  ): Promise<CommitId> {
    const base = await git.run([`--git-dir=${gitDir}`, 'merge-base', cachedMainRef, commit], {
      signal,
    });
    const start = parseCommitId(base.trim());
    if (!start.ok) {
      throw new Error('git answered a commit ID that does not parse.');
    }
    return start.value;
  }

  return {
    downloadPath: downloadOf,

    create: async (job, signal) => {
      const gitDir = cacheOf(job);
      const path = workspaceOf(job);
      const branch = runBranch(job.subjectId, job.runId);
      await ensureCache(gitDir, signal);
      // Replaces the cache's view of main with the bundle's, whatever it held before.
      await git.run(
        [
          `--git-dir=${gitDir}`,
          'fetch',
          '--quiet',
          '--no-tags',
          downloadOf(job),
          `+refs/heads/main:${cachedMainRef}`,
          // Its commits only, no ref: the worktree made below is what keeps them.
          ...(job.baseRunId === null
            ? []
            : [`refs/heads/${runBranch(job.subjectId, job.baseRunId)}`]),
        ],
        { signal },
      );
      try {
        await git.run([`--git-dir=${gitDir}`, 'cat-file', '-e', `${job.baseCommit}^{commit}`], {
          signal,
        });
      } catch (error) {
        if (error instanceof GitFailed) {
          throw new BaseCommitMissing();
        }
        throw error;
      }
      await removeWorktree(gitDir, path, signal);
      if (shared === undefined) {
        await mkdir(workspacesDir, { recursive: true });
      }
      // The shared folder is there already, and git takes an empty one.
      await git.run(
        [`--git-dir=${gitDir}`, 'worktree', 'add', '--quiet', '-B', branch, path, job.baseCommit],
        { signal },
      );
      const worktreeGitDir = await git.run(['rev-parse', '--absolute-git-dir'], {
        signal,
        cwd: path,
      });
      return {
        path,
        branch,
        gitDir: worktreeGitDir.trim(),
        pipelineCommit:
          job.baseRunId === null
            ? job.baseCommit
            : await startOnMain(gitDir, job.baseCommit, signal),
      };
    },

    remove: async (job, signal) => {
      const gitDir = cacheOf(job);
      await removeWorktree(gitDir, workspaceOf(job), signal);
      if (await exists(gitDir)) {
        const branch = runBranch(job.subjectId, job.runId);
        const branches = await runBranches(gitDir, signal);
        await deleteBranches(
          gitDir,
          branches.filter((name) => name === branch),
          signal,
        );
      }
      await rm(downloadOf(job), { force: true });
    },

    sweep: async (signal) => {
      const workspaces = await entries(workspacesDir);
      const inShared = shared === undefined ? [] : await entries(shared.path);
      await shared?.empty(signal);
      const downloads = await entries(downloadsDir);
      await rm(workspacesDir, { recursive: true, force: true });
      await rm(downloadsDir, { recursive: true, force: true });
      await rm(pathInside(repositoriesDir, '.tmp'), { recursive: true, force: true });
      let branches = 0;
      for (const org of await entries(repositoriesDir)) {
        for (const repository of await entries(join(repositoriesDir, org))) {
          const gitDir = join(repositoriesDir, org, repository);
          await git.run([`--git-dir=${gitDir}`, 'worktree', 'prune'], { signal });
          const leftover = await runBranches(gitDir, signal);
          await deleteBranches(gitDir, leftover, signal);
          branches += leftover.length;
        }
      }
      const left = workspaces.length + (inShared.length > 0 ? 1 : 0);
      return { workspaces: left, downloads: downloads.length, branches };
    },
  };
}
