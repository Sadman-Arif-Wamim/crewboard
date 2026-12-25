// Builds the git bundle a runner fetches for its job (ADR 0028): the project's `main`, and the
// branch of the ticket's earlier run when the job continues from it (ADR 0033), checked to hold the
// job's base commit. Each build runs git on the server, so builds are capped, each has a
// timeout, and the bundle lives in a temporary folder of the server's own that is removed on
// every path: a refusal, a failure, a timeout, or a download that ends or is cut off.
import { createReadStream, type ReadStream } from 'node:fs';
import { access, constants, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommitId } from '@crewboard/domain';
import { GitFailed, repositoryPath, type Git } from '@crewboard/git';
import { err, ok, type OrgId, type ProjectId, type Result } from '@crewboard/kernel';
import { createGitSlots, type GitSlots } from './git-slots.ts';

/** How long a refused fetch should wait before trying again. */
export const bundleRetryAfterSeconds = 5;

export interface BundleLimits {
  /** How many bundles the server builds at once; more are refused with 503. */
  readonly maxConcurrentBuilds: number;
  /** How long one build may run before git is stopped. */
  readonly buildTimeoutMs: number;
}

/** A built bundle on disk. `dispose` removes it, at most once, and never throws. */
export interface BuiltBundle {
  readonly path: string;
  readonly sizeBytes: number;
  dispose(): Promise<void>;
}

export type BundleBuild =
  | { readonly kind: 'built'; readonly bundle: BuiltBundle }
  /** The server is already building as many bundles as it may. */
  | { readonly kind: 'busy' }
  /** The base commit is not in the repository, or not on the branch the job starts from. */
  | { readonly kind: 'base-commit-unavailable' }
  /** git ran past the build timeout and was stopped. */
  | { readonly kind: 'timed-out' };

export interface BundleRequest {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly baseCommit: CommitId;
  /** The run's branch that holds `baseCommit`; null when the job starts from `main`. */
  readonly baseBranch: string | null;
}

export interface RepositoryBundler {
  /**
   * Builds a bundle of the project's `main`, and of `baseBranch` when there is one. The branch the
   * job starts from must hold `baseCommit`.
   */
  build(request: BundleRequest, signal: AbortSignal): Promise<BundleBuild>;
}

export interface BundlerDeps {
  readonly git: Git;
  readonly reposDir: string;
  /** The server's own temporary folder; each build makes and removes a folder inside it. */
  readonly tempDir: string;
  readonly limits: BundleLimits;
  /**
   * The git work the server may run at once, shared with importing runs' branches. Defaults to
   * slots of the bundler's own, `limits.maxConcurrentBuilds` of them.
   */
  readonly slots?: GitSlots;
  /** Aborts after the given time. Tests pass one they abort themselves. */
  readonly timeoutSignal?: (timeoutMs: number) => AbortSignal;
  readonly log: { warn(fields: object, message: string): void };
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Whether `baseCommit` is a commit in the repository, and on the branch `ref`. */
async function isOn(
  git: Git,
  gitDir: string,
  baseCommit: CommitId,
  ref: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await git.run([`--git-dir=${gitDir}`, 'cat-file', '-e', `${baseCommit}^{commit}`], { signal });
    await git.run([`--git-dir=${gitDir}`, 'merge-base', '--is-ancestor', baseCommit, ref], {
      signal,
    });
    return true;
  } catch (error) {
    // Both commands answer "no" with a failure exit code; anything else is a fault.
    if (error instanceof GitFailed) {
      return false;
    }
    throw error;
  }
}

export function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

export function createRepositoryBundler(deps: BundlerDeps): RepositoryBundler {
  const timeoutSignal = deps.timeoutSignal ?? ((timeoutMs) => AbortSignal.timeout(timeoutMs));
  const slots = deps.slots ?? createGitSlots(deps.limits.maxConcurrentBuilds);

  return {
    build: async (request, signal) => {
      const release = await slots.acquireForRunner();
      if (release === undefined) {
        return { kind: 'busy' };
      }
      const timeout = timeoutSignal(deps.limits.buildTimeoutMs);
      const stopped = AbortSignal.any([signal, timeout]);
      let folder: string | undefined;
      let handedOver = false;
      try {
        const gitDir = repositoryPath(deps.reposDir, request.orgId, request.projectId);
        if (!(await exists(gitDir))) {
          // Jobs are created only once their project's repository is ready, so this is a
          // misconfigured server, such as one without the repositories volume.
          throw new Error("The job's project has no repository in CREWBOARD_REPOS_DIR.");
        }
        const main = 'refs/heads/main';
        const base = request.baseBranch === null ? main : `refs/heads/${request.baseBranch}`;
        if (!(await isOn(deps.git, gitDir, request.baseCommit, base, stopped))) {
          return { kind: 'base-commit-unavailable' };
        }
        folder = await mkdtemp(join(deps.tempDir, 'bundle-'));
        const path = join(folder, 'repository.bundle');
        await deps.git.run(
          [`--git-dir=${gitDir}`, 'bundle', 'create', '--quiet', path, ...new Set([main, base])],
          { signal: stopped },
        );
        const { size } = await stat(path);
        handedOver = true;
        return { kind: 'built', bundle: disposable(folder, path, size, deps.log) };
      } catch (error) {
        if (!signal.aborted && (timeout.aborted || isTimeout(error))) {
          return { kind: 'timed-out' };
        }
        throw error;
      } finally {
        release();
        if (!handedOver && folder !== undefined) {
          await removeFolder(folder, deps.log);
        }
      }
    },
  };
}

export async function removeFolder(folder: string, log: BundlerDeps['log']): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true });
  } catch (error) {
    log.warn({ err: error }, 'could not remove a temporary bundle folder');
  }
}

/** The bundle at `path`, which goes with its folder. */
export function disposable(
  folder: string,
  path: string,
  sizeBytes: number,
  log: BundlerDeps['log'],
): BuiltBundle {
  let removal: Promise<void> | undefined;
  return {
    path,
    sizeBytes,
    dispose: () => (removal ??= removeFolder(folder, log)),
  };
}

/**
 * A stream of the bundle's bytes that removes the bundle once it closes: after the last byte,
 * on a read error, or when the response is cut off and the server destroys the stream. A client
 * that reads nothing for `stallMs` is cut off, so it cannot keep the file on the server's disk.
 */
export function bundleStream(bundle: BuiltBundle, stallMs = 60_000): ReadStream {
  const stream = createReadStream(bundle.path);
  let readBefore = -1;
  const watch = setInterval(() => {
    if (stream.bytesRead === readBefore) {
      stream.destroy(new Error('The client stopped reading the bundle.'));
    }
    readBefore = stream.bytesRead;
  }, stallMs);
  stream.once('close', () => {
    clearInterval(watch);
    void bundle.dispose();
  });
  return stream;
}

/** Makes the server's own temporary folder for bundles, which only its user can open. */
export async function createBundleTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'crewboard-server-'));
}

/**
 * Why the server cannot use the repositories folder; it refuses to start rather than fail every
 * fetch and push.
 */
export type RepositoriesUnreadable =
  /** The folder cannot be read and written: since ADR 0029 the server writes runs' branches. */
  | { readonly kind: 'not-readable'; readonly cause: unknown }
  | { readonly kind: 'git-missing'; readonly cause: unknown };

/**
 * Checks, at startup, that the server can read and write the repositories folder and run git, and returns
 * git's version.
 */
export async function checkRepositoriesReadable(
  deps: { readonly git: Git; readonly dir: string },
  signal: AbortSignal,
): Promise<Result<string, RepositoriesUnreadable>> {
  try {
    await access(deps.dir, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (cause) {
    return err({ kind: 'not-readable', cause });
  }
  try {
    return ok((await deps.git.run(['--version'], { signal })).trim());
  } catch (cause) {
    signal.throwIfAborted();
    return err({ kind: 'git-missing', cause });
  }
}
