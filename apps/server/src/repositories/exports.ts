// Builds the git bundles people download (ADR 0052): a project's `main`, or the branch of one run.
// Each names a HEAD, so `git clone` checks files out. Building runs git on the server, which runners
// need too, and they go first: a runner that finds no free slot stops a download's git, and the
// download starts over once a slot is free. The person sees only a slower start.
import { mkdtemp, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitFailed, repositoryPath, type Git } from '@crewboard/git';
import type { OrgId, ProjectId } from '@crewboard/kernel';
import { disposable, isTimeout, removeFolder, type BuiltBundle } from './bundles.ts';
import type { DownloadSlot, GitSlots } from './git-slots.ts';

/** How long a refused download should wait before trying again. */
export const exportRetryAfterSeconds = 15;

export interface ExportRequest {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  /** The branch of one run, such as `crewboard/<ticket_id>/<run_id>`; null for the project's main. */
  readonly runBranch: string | null;
}

export type ExportBuild =
  | { readonly kind: 'built'; readonly bundle: BuiltBundle }
  /** Runners kept every slot busy, or too many downloads are under way. */
  | { readonly kind: 'busy' }
  /** git ran past the build timeout and was stopped. */
  | { readonly kind: 'timed-out' }
  /** The run has no branch: it changed nothing, or has not pushed yet. */
  | { readonly kind: 'no-branch' };

export interface RepositoryExporter {
  build(request: ExportRequest, signal: AbortSignal): Promise<ExportBuild>;
}

export interface ExportLimits {
  /** How long one try at a build may run before git is stopped. */
  readonly buildTimeoutMs: number;
  /** How long a try waits for a slot. Defaults to 20 seconds. */
  readonly slotWaitMs?: number;
  /** How many more times a build starts after giving its slot to a runner. Defaults to 3. */
  readonly restarts?: number;
  /** Downloads building or on their way at once, each a file on the server's disk. Defaults to 4. */
  readonly maxFiles?: number;
}

export interface ExporterDeps {
  readonly git: Git;
  readonly reposDir: string;
  /** The server's own temporary folder; each build makes and removes a folder inside it. */
  readonly tempDir: string;
  readonly slots: GitSlots;
  readonly limits: ExportLimits;
  readonly log: { warn(fields: object, message: string): void };
}

export function createRepositoryExporter(deps: ExporterDeps): RepositoryExporter {
  const { git, limits } = deps;
  const { slotWaitMs = 20_000, restarts = 3, maxFiles = 4 } = limits;
  let files = 0;

  /** The commit at the run's branch, or undefined if the project has no such branch. */
  async function runCommit(gitDir: string, ref: string, signal: AbortSignal) {
    try {
      const at = [`--git-dir=${gitDir}`, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`];
      return (await git.run(at, { signal })).trim();
    } catch (error) {
      if (error instanceof GitFailed) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * A repository whose HEAD is the run's branch. The project's own HEAD is `main`, and a clone
   * checks HEAD out. It borrows the project's objects and copies none.
   */
  async function borrowing(
    folder: string,
    gitDir: string,
    run: { readonly branch: string; readonly commit: string },
    signal: AbortSignal,
  ): Promise<string> {
    const path = join(folder, 'run.git');
    const options = ['--bare', '--quiet', '--template=', `--initial-branch=${run.branch}`];
    await git.run(['init', ...options, path], { signal });
    await writeFile(join(path, 'objects', 'info', 'alternates'), `${join(gitDir, 'objects')}\n`);
    const ref = `refs/heads/${run.branch}`;
    await git.run([`--git-dir=${path}`, 'update-ref', ref, run.commit], { signal });
    return path;
  }

  /** Builds the bundle in `folder`, or answers undefined when the run has no branch. */
  async function buildIn(folder: string, request: ExportRequest, signal: AbortSignal) {
    const { runBranch } = request;
    const gitDir = repositoryPath(deps.reposDir, request.orgId, request.projectId);
    let source = gitDir;
    if (runBranch !== null) {
      const commit = await runCommit(gitDir, `refs/heads/${runBranch}`, signal);
      if (commit === undefined) {
        return undefined;
      }
      source = await borrowing(folder, gitDir, { branch: runBranch, commit }, signal);
    }
    const path = join(folder, 'repository.bundle');
    const refs = ['HEAD', `refs/heads/${runBranch ?? 'main'}`];
    await git.run([`--git-dir=${source}`, 'bundle', 'create', '--quiet', path, ...refs], {
      signal,
    });
    return { path, sizeBytes: (await stat(path)).size };
  }

  /** One try while holding `slot`. `given-away` when a runner took it. */
  async function tryBuild(
    slot: DownloadSlot,
    request: ExportRequest,
    signal: AbortSignal,
  ): Promise<ExportBuild | { readonly kind: 'given-away' }> {
    const timeout = AbortSignal.timeout(limits.buildTimeoutMs);
    let folder: string | undefined;
    let isHandedOver = false;
    try {
      folder = await mkdtemp(join(deps.tempDir, 'export-'));
      const stopped = AbortSignal.any([signal, slot.givenAway, timeout]);
      const built = await buildIn(folder, request, stopped);
      if (built === undefined) {
        return { kind: 'no-branch' };
      }
      isHandedOver = true;
      const bundle = disposable(folder, built.path, built.sizeBytes, deps.log);
      return { kind: 'built', bundle };
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      if (slot.givenAway.aborted) {
        return { kind: 'given-away' };
      }
      if (timeout.aborted || isTimeout(error)) {
        return { kind: 'timed-out' };
      }
      throw error;
    } finally {
      // git has stopped by now, so the runner that waits for the slot does not share it.
      slot.release();
      if (!isHandedOver && folder !== undefined) {
        await removeFolder(folder, deps.log);
      }
    }
  }

  async function buildWhenFree(request: ExportRequest, signal: AbortSignal): Promise<ExportBuild> {
    for (let attempt = 0; attempt <= restarts; attempt += 1) {
      const slot = await deps.slots.acquireForDownload(slotWaitMs, signal);
      if (slot === undefined) {
        break;
      }
      const build = await tryBuild(slot, request, signal);
      if (build.kind !== 'given-away') {
        return build;
      }
    }
    return { kind: 'busy' };
  }

  return {
    build: async (request, signal) => {
      if (files >= maxFiles) {
        return { kind: 'busy' };
      }
      files += 1;
      let isGone = false;
      const gone = () => {
        if (!isGone) {
          isGone = true;
          files -= 1;
        }
      };
      try {
        const build = await buildWhenFree(request, signal);
        if (build.kind !== 'built') {
          gone();
          return build;
        }
        const { bundle } = build;
        const dispose = () => bundle.dispose().finally(gone);
        return { kind: 'built', bundle: { ...bundle, dispose } };
      } catch (error) {
        gone();
        throw error;
      }
    },
  };
}
