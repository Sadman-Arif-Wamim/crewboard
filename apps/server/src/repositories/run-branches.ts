// Run branches in each project's repository (ADR 0029). A runner pushes its run's work as a git
// bundle; the server checks it in a scratch repository of its own before anything reaches the
// project, then writes exactly one ref: the job's `refs/heads/crewboard/<ticket>/<run>`.
//
// `writeRunBranch` is the server's only write to a project repository. It refuses any ref outside
// `refs/heads/crewboard/`, so no bug elsewhere can move `main` or any other ref.
import { open, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  parseCommitId,
  runBranchName,
  ticketIdOf,
  type CommitId,
  type LeasedStageJob,
  type StageJobWork,
} from '@crewboard/domain';
import {
  changedGitlinks,
  GitFailed,
  gitIdentity,
  GitOutputTooLarge,
  maxRawDiffBytes,
  rawDiffArguments,
  repositoryPath,
  type Git,
} from '@crewboard/git';
import type { GitSlots } from './git-slots.ts';

/** What importing a run's branch came to; the app's port of the same name. */
export type RunBranchImport =
  | { readonly kind: 'imported'; readonly commit: CommitId }
  /** The bundle is not a branch this job may push; `message` says why. */
  | { readonly kind: 'refused'; readonly message: string }
  /** The server runs as much git as it may; try again later. */
  | { readonly kind: 'busy' }
  | { readonly kind: 'timed-out' };

/** The run branches of every project, as the app's RunBranches port reads and writes them. */
export interface RunBranches {
  tipOf(job: StageJobWork, signal: AbortSignal): Promise<CommitId | undefined>;
  importBundle(
    job: LeasedStageJob,
    bundlePath: string,
    signal: AbortSignal,
  ): Promise<RunBranchImport>;
}

/** The only refs the server ever writes. */
export const runBranchPrefix = 'refs/heads/crewboard/';

/** A ref name the server may write: under the prefix, in plain segments, nothing git reinterprets. */
const writableRef = /^refs\/heads\/crewboard\/[A-Za-z0-9-]+(\/[A-Za-z0-9-]+)*$/;

/** The most commits a run may add on its base commit; a branch with more is refused. */
export const maxRunBranchCommits = 1000;

/** The ref a scratch repository holds the pushed tip under while it is checked. */
const incomingRef = 'refs/crewboard/incoming';

/** The most a bundle's header may take before its pack starts. */
const maxHeaderBytes = 64 * 1024;

export interface RunBranchLimits {
  /** How long one import may run before git is stopped. */
  readonly timeoutMs: number;
  /** The most commits a run may add on its base commit. */
  readonly maxCommits: number;
}

export interface RunBranchDeps {
  readonly git: Git;
  readonly reposDir: string;
  /** The server's own temporary folder; each import makes and removes a folder inside it. */
  readonly tempDir: string;
  readonly slots: GitSlots;
  readonly limits: RunBranchLimits;
  /** Aborts after the given time. Tests pass one they abort themselves. */
  readonly timeoutSignal?: (timeoutMs: number) => AbortSignal;
  readonly log: { warn(fields: object, message: string): void };
}

/** The server refused to write a ref outside `refs/heads/crewboard/`. A bug, never an input. */
export class RefNotWritable extends Error {
  override readonly name = 'RefNotWritable';

  constructor(ref: string) {
    super(`The server writes only refs under ${runBranchPrefix}; refused ${JSON.stringify(ref)}.`);
  }
}

/**
 * Points `ref` of the project repository at `tip`, fetching its objects from `source`, a
 * repository that has them. The server's one write to a project repository: it refuses any ref
 * outside `refs/heads/crewboard/`, fetches no tags, checks every object it receives, and moves
 * only the ref named.
 */
export async function writeRunBranch(
  git: Git,
  input: {
    readonly gitDir: string;
    readonly ref: string;
    readonly source: string;
    readonly sourceRef: string;
    readonly tip: CommitId;
  },
  signal: AbortSignal,
): Promise<void> {
  if (!writableRef.test(input.ref)) {
    throw new RefNotWritable(input.ref);
  }
  await git.run(
    [
      `--git-dir=${input.gitDir}`,
      '-c',
      'fetch.fsckObjects=true',
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      input.source,
      `+${input.sourceRef}:${input.ref}`,
    ],
    { signal },
  );
  const written = await git.run([`--git-dir=${input.gitDir}`, 'rev-parse', '--verify', input.ref], {
    signal,
  });
  if (written.trim() !== input.tip) {
    throw new Error('The run’s branch does not point at the commit just written.');
  }
}

/** What a bundle's header lists: the commits it needs, and the refs it carries. */
interface BundleHeader {
  readonly prerequisites: readonly string[];
  readonly refs: readonly { readonly commit: string; readonly ref: string }[];
}

/** Reads a bundle's header, or undefined if the file does not start with one. */
async function readBundleHeader(path: string): Promise<BundleHeader | undefined> {
  const file = await open(path, 'r');
  let text: string;
  try {
    const buffer = Buffer.alloc(maxHeaderBytes);
    const { bytesRead } = await file.read(buffer, 0, maxHeaderBytes, 0);
    text = buffer.subarray(0, bytesRead).toString('latin1');
  } finally {
    await file.close();
  }
  const end = text.indexOf('\n\n');
  if (end === -1) {
    return undefined;
  }
  const [signature, ...lines] = text.slice(0, end).split('\n');
  if (signature !== '# v2 git bundle' && signature !== '# v3 git bundle') {
    return undefined;
  }
  const prerequisites: string[] = [];
  const refs: { commit: string; ref: string }[] = [];
  for (const line of lines) {
    if (line.startsWith('@')) {
      continue;
    }
    const prerequisite = /^-([0-9a-f]{40})(?: .*)?$/.exec(line);
    const carried = /^([0-9a-f]{40}) (\S+)$/.exec(line);
    if (prerequisite?.[1] !== undefined) {
      prerequisites.push(prerequisite[1]);
    } else if (carried?.[1] !== undefined && carried[2] !== undefined) {
      refs.push({ commit: carried[1], ref: carried[2] });
    } else {
      return undefined;
    }
  }
  return { prerequisites, refs };
}

class Refused extends Error {
  override readonly name = 'Refused';
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

/** The run branch of `job`, a ticket's, as a full ref name. A brief's job has no branch. */
export function runBranchRef(job: StageJobWork): string {
  return `refs/heads/${runBranchName(ticketIdOf(job), job.runId)}`;
}

export function createRunBranches(deps: RunBranchDeps): RunBranches {
  const timeoutSignal = deps.timeoutSignal ?? ((timeoutMs) => AbortSignal.timeout(timeoutMs));
  const { git } = deps;
  const gitDirOf = (job: StageJobWork) => repositoryPath(deps.reposDir, job.orgId, job.projectId);

  /**
   * Whether the branch adds or moves a gitlink. Later runs start from this tip, and git would run
   * what an agent wrote in a submodule's folder there (ADR 0045).
   */
  async function changesSubmodules(
    at: string,
    base: CommitId,
    tip: CommitId,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      const raw = await git.run([at, 'diff-tree', '-r', ...rawDiffArguments, base, tip], {
        signal,
        maxOutputBytes: maxRawDiffBytes,
      });
      return changedGitlinks(raw).length > 0;
    } catch (error) {
      if (error instanceof GitOutputTooLarge) {
        throw new Refused('The run’s branch changes too many files to check.');
      }
      throw error;
    }
  }

  /** Checks the pushed commits in the scratch repository and answers the tip. */
  async function checkIncoming(
    scratch: string,
    job: LeasedStageJob,
    signal: AbortSignal,
  ): Promise<CommitId> {
    const at = `--git-dir=${scratch}`;
    const tip = parseCommitId(
      (await git.run([at, 'rev-parse', '--verify', `${incomingRef}^{commit}`], { signal })).trim(),
    );
    if (!tip.ok) {
      throw new Refused('The bundle’s branch is not a commit.');
    }
    const range = `${job.baseCommit}..${tip.value}`;
    try {
      await git.run([at, 'merge-base', '--is-ancestor', job.baseCommit, tip.value], { signal });
    } catch (error) {
      if (error instanceof GitFailed) {
        throw new Refused('The run’s branch is not built on the job’s base commit.');
      }
      throw error;
    }
    const count = Number((await git.run([at, 'rev-list', '--count', range], { signal })).trim());
    if (count === 0) {
      throw new Refused('The run’s branch adds no commit on the job’s base commit.');
    }
    if (count > deps.limits.maxCommits) {
      throw new Refused(
        `The run’s branch adds more than ${String(deps.limits.maxCommits)} commits.`,
      );
    }
    if ((await git.run([at, 'rev-list', '--min-parents=2', range], { signal })).trim() !== '') {
      throw new Refused('The run’s branch holds a merge commit.');
    }
    const identities = await git.run([at, 'log', '--format=%an <%ae>%n%cn <%ce>', range], {
      signal,
    });
    const expected = `${gitIdentity.name} <${gitIdentity.email}>`;
    if (identities.split('\n').some((line) => line !== '' && line !== expected)) {
      throw new Refused(`Every commit on the run’s branch must be by ${expected}.`);
    }
    if (await changesSubmodules(at, job.baseCommit, tip.value, signal)) {
      throw new Refused('The run’s branch adds a submodule, or moves one to another commit.');
    }
    return tip.value;
  }

  async function importIn(
    folder: string,
    job: LeasedStageJob,
    bundlePath: string,
    signal: AbortSignal,
  ): Promise<RunBranchImport> {
    const ref = runBranchRef(job);
    const header = await readBundleHeader(bundlePath);
    if (header === undefined) {
      throw new Refused('The upload is not a git bundle.');
    }
    const [carried, ...more] = header.refs;
    if (carried === undefined || more.length > 0 || carried.ref !== ref) {
      throw new Refused(`The bundle must carry exactly one ref, ${ref}.`);
    }
    if (
      header.prerequisites.length === 0 ||
      header.prerequisites.some((commit) => commit !== job.baseCommit)
    ) {
      throw new Refused('The bundle must need exactly the job’s base commit, and nothing else.');
    }
    const gitDir = gitDirOf(job);
    const scratch = join(folder, 'scratch.git');
    await git.run(['init', '--bare', '--quiet', scratch], { signal });
    // The scratch repository borrows the project's objects, reading them only, so the bundle's
    // prerequisite resolves without copying the project and nothing is written there yet.
    await writeFile(join(scratch, 'objects', 'info', 'alternates'), `${join(gitDir, 'objects')}\n`);
    try {
      await git.run(
        [
          `--git-dir=${scratch}`,
          '-c',
          'fetch.fsckObjects=true',
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-write-fetch-head',
          bundlePath,
          `${ref}:${incomingRef}`,
        ],
        { signal },
      );
    } catch (error) {
      if (error instanceof GitFailed) {
        throw new Refused('git could not read the bundle, or found an object it refuses.');
      }
      throw error;
    }
    const tip = await checkIncoming(scratch, job, signal);
    await writeRunBranch(
      git,
      { gitDir, ref, source: scratch, sourceRef: incomingRef, tip },
      signal,
    );
    return { kind: 'imported', commit: tip };
  }

  return {
    tipOf: async (job, signal) => {
      try {
        const tip = await git.run(
          [`--git-dir=${gitDirOf(job)}`, 'rev-parse', '--verify', `${runBranchRef(job)}^{commit}`],
          { signal: AbortSignal.any([signal, timeoutSignal(deps.limits.timeoutMs)]) },
        );
        const parsed = parseCommitId(tip.trim());
        return parsed.ok ? parsed.value : undefined;
      } catch (error) {
        if (error instanceof GitFailed) {
          return undefined;
        }
        throw error;
      }
    },

    importBundle: async (job, bundlePath, signal) => {
      const release = deps.slots.tryAcquire();
      if (release === undefined) {
        return { kind: 'busy' };
      }
      const timeout = timeoutSignal(deps.limits.timeoutMs);
      let folder: string | undefined;
      try {
        folder = await mkdtemp(join(deps.tempDir, 'branch-'));
        return await importIn(folder, job, bundlePath, AbortSignal.any([signal, timeout]));
      } catch (error) {
        if (error instanceof Refused) {
          return { kind: 'refused', message: error.message };
        }
        if (!signal.aborted && (timeout.aborted || isTimeout(error))) {
          return { kind: 'timed-out' };
        }
        throw error;
      } finally {
        release();
        if (folder !== undefined) {
          await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
            deps.log.warn({ err: error }, 'could not remove a temporary branch folder');
          });
        }
      }
    },
  };
}
