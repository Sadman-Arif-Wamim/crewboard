import { access, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCommitId, type CommitId, type SeedName, type StartingPoint } from '@crewboard/domain';
import {
  assertNever,
  err,
  ok,
  type DomainError,
  type OrgId,
  type ProjectId,
  type Result,
} from '@crewboard/kernel';
import { GitFailed, type Git } from './git.ts';

/** The seeds shipped with the worker, one folder per name in the domain's `seedNames`. */
export const seedsDir = fileURLToPath(new URL('../../seeds/', import.meta.url));

/**
 * The repository's `main` exists but does not hold the commit crewboard would have made.
 * Something other than crewboard wrote it; retrying cannot fix that (ADR 0025).
 */
export type RepositoryConflict = DomainError<'RepositoryConflict'>;

export interface CreateRepositoryDeps {
  readonly git: Git;
  /** Where every project's bare repository lives. */
  readonly reposDir: string;
  /** Where the seeds are; `seedsDir` outside tests. */
  readonly seedsDir: string;
}

export interface RepositoryRequest {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly startingPoint: StartingPoint;
  /** The project's creation time: the first commit's date, so every attempt makes one commit. */
  readonly createdAtEpochMs: number;
}

/** Git's object ID of nothing: as `update-ref`'s old value, it creates the ref only if absent. */
const absentRef = '0'.repeat(40);

/** `child` resolved inside `root`, refusing anything that would land elsewhere. */
function inside(root: string, ...parts: readonly string[]): string {
  const base = resolve(root);
  const path = resolve(base, ...parts);
  if (relative(base, path) !== join(...parts)) {
    throw new Error('A repository or seed path would leave its folder.');
  }
  return path;
}

/**
 * Where a project's bare repository lives: `<reposDir>/<org_id>/<project_id>.git`. Built only
 * from parsed IDs, which are UUIDs, and checked to stay inside `reposDir` all the same.
 */
export function repositoryPath(reposDir: string, orgId: OrgId, projectId: ProjectId): string {
  return inside(reposDir, orgId, `${projectId}.git`);
}

function seedPath(dir: string, seed: SeedName): string {
  return inside(dir, seed);
}

function commitMessage(startingPoint: StartingPoint): string {
  switch (startingPoint.kind) {
    case 'empty':
      return 'Start the project with an empty repository';
    case 'seed':
      return `Start the project from the ${startingPoint.seed} seed`;
    default:
      return assertNever(startingPoint);
  }
}

/** Writes the first commit's tree into the repository, through an index of its own. */
async function writeTree(
  deps: CreateRepositoryDeps,
  gitDir: string,
  startingPoint: StartingPoint,
  signal: AbortSignal,
): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), 'crewboard-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    switch (startingPoint.kind) {
      case 'empty':
        break;
      case 'seed': {
        const workTree = seedPath(deps.seedsDir, startingPoint.seed);
        await deps.git.run([`--git-dir=${gitDir}`, `--work-tree=${workTree}`, 'add', '--all'], {
          cwd: workTree,
          env,
          signal,
        });
        break;
      }
      default:
        assertNever(startingPoint);
    }
    return (await deps.git.run([`--git-dir=${gitDir}`, 'write-tree'], { env, signal })).trim();
  } finally {
    await rm(scratch, { recursive: true, force: true });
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

/**
 * Makes `gitDir` a bare repository whose HEAD is `main`, unless it already is one. Two `git init`
 * runs on one path collide on git's config lock, so it is initialized in a scratch folder of its
 * own and renamed into place: the rename is atomic, so a repository is either whole or absent.
 * Scratch folders live in `.tmp`, a name no organization ID can take.
 */
async function initBare(
  deps: CreateRepositoryDeps,
  gitDir: string,
  signal: AbortSignal,
): Promise<void> {
  if (await exists(join(gitDir, 'HEAD'))) {
    return;
  }
  const scratchRoot = inside(deps.reposDir, '.tmp');
  await mkdir(scratchRoot, { recursive: true });
  const scratch = await mkdtemp(join(scratchRoot, 'init-'));
  try {
    await deps.git.run(
      ['init', '--bare', '--quiet', '--template=', '--initial-branch=main', scratch],
      { signal },
    );
    await mkdir(dirname(gitDir), { recursive: true });
    await rename(scratch, gitDir);
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    // Another attempt put its repository in place first: use that one.
    if (!(await exists(join(gitDir, 'HEAD')))) {
      throw error;
    }
  }
}

/** The commit `main` points at, or `undefined` if there is no `main`. */
async function mainCommit(
  git: Git,
  gitDir: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const out = await git.run(
      [`--git-dir=${gitDir}`, 'rev-parse', '--verify', '--quiet', 'refs/heads/main^{commit}'],
      { signal },
    );
    return out.trim();
  } catch (error) {
    if (error instanceof GitFailed && error.exitCode === 1) {
      return undefined;
    }
    throw error;
  }
}

async function isAncestor(
  git: Git,
  gitDir: string,
  commit: string,
  of: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await git.run([`--git-dir=${gitDir}`, 'merge-base', '--is-ancestor', commit, of], { signal });
    return true;
  } catch (error) {
    if (error instanceof GitFailed && error.exitCode === 1) {
      return false;
    }
    throw error;
  }
}

/**
 * Creates the project's bare repository with its first commit on `main`, and returns that
 * commit. Safe to repeat and to run twice at once: the commit is the same on every attempt,
 * because its tree, message, identity and dates are fixed, and `main` is created only if it does
 * not exist yet. A `main` that already holds the commit, perhaps with later work on top, is
 * accepted. Throws `GitFailed`, file system errors or the signal's reason on faults worth
 * retrying.
 */
export async function createRepository(
  deps: CreateRepositoryDeps,
  request: RepositoryRequest,
  signal: AbortSignal,
): Promise<Result<CommitId, RepositoryConflict>> {
  const gitDir = repositoryPath(deps.reposDir, request.orgId, request.projectId);
  await initBare(deps, gitDir, signal);
  const tree = await writeTree(deps, gitDir, request.startingPoint, signal);
  // Git's raw date format: whole seconds since the epoch, in UTC.
  const date = `${String(Math.floor(request.createdAtEpochMs / 1000))} +0000`;
  const printed = await deps.git.run(
    [`--git-dir=${gitDir}`, 'commit-tree', tree, '-m', commitMessage(request.startingPoint)],
    { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, signal },
  );
  const commit = parseCommitId(printed.trim());
  if (!commit.ok) {
    throw new Error('git commit-tree printed something other than a commit ID.');
  }
  try {
    await deps.git.run(
      [
        `--git-dir=${gitDir}`,
        'update-ref',
        '-m',
        'crewboard: first commit',
        'refs/heads/main',
        commit.value,
        absentRef,
      ],
      { signal },
    );
    return ok(commit.value);
  } catch (error) {
    if (!(error instanceof GitFailed)) {
      throw error;
    }
    // Most often an earlier attempt already created main. Anything else is rethrown.
    const main = await mainCommit(deps.git, gitDir, signal);
    if (main === undefined) {
      throw error;
    }
    if (await isAncestor(deps.git, gitDir, commit.value, main, signal)) {
      return ok(commit.value);
    }
    return err({
      code: 'RepositoryConflict',
      message: 'The repository’s main branch does not hold the first commit crewboard made.',
    });
  }
}
