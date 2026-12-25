// Importing a run's branch against real git (ADR 0029): only the job's own branch is written,
// only when it builds on the job's base commit under crewboard's identity, and the server's
// temporary folder is left empty on every path.
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseCommitId,
  parseFencingToken,
  ticketIdOf,
  type CommitId,
  type LeasedStageJob,
} from '@crewboard/domain';
import { createGit, repositoryPath, type Git } from '@crewboard/git';
import {
  LeaseId,
  OrgId,
  ProjectId,
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGitSlots } from './git-slots.ts';
import {
  createRunBranches,
  RefNotWritable,
  runBranchRef,
  writeRunBranch,
  type RunBranchDeps,
} from './run-branches.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(29),
);
const git: Git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
const silentLog = { warn: () => undefined };

function commitId(value: string): CommitId {
  const parsed = parseCommitId(value.trim());
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

let root: string;
let reposDir: string;
let tempDir: string;
let gitDir: string;
let work: string;
let base: CommitId;
let job: LeasedStageJob;

/** Commits a tree holding `files` in `repo`, on `parents`, as `env` says who commits. */
async function commitFiles(
  repo: string,
  files: Readonly<Record<string, string>>,
  parents: readonly CommitId[],
  env: Readonly<Record<string, string>> = {},
): Promise<CommitId> {
  const index = join(root, `index-${String(Math.random()).slice(2)}`);
  for (const [path, content] of Object.entries(files)) {
    const blob = await git.run(
      [`--git-dir=${repo}`, 'hash-object', '-w', await writeTemp(content)],
      { signal },
    );
    await git.run(
      [
        `--git-dir=${repo}`,
        'update-index',
        '--add',
        '--cacheinfo',
        `100644,${blob.trim()},${path}`,
      ],
      { signal, env: { GIT_INDEX_FILE: index } },
    );
  }
  const tree = await git.run([`--git-dir=${repo}`, 'write-tree'], {
    signal,
    env: { GIT_INDEX_FILE: index },
  });
  return commitId(
    await git.run(
      [
        `--git-dir=${repo}`,
        'commit-tree',
        tree.trim(),
        '-m',
        'Example commit',
        ...parents.flatMap((parent) => ['-p', parent]),
      ],
      { signal, env },
    ),
  );
}

/** Writes `content` to a new file, and answers its path. */
async function writeTemp(content: string): Promise<string> {
  const path = join(await mkdtemp(join(root, 'blob-')), 'content');
  await writeFile(path, content);
  return path;
}

/** A bundle of `ref` in the work repository pointing at `tip`, needing `prerequisite`. */
async function aBundle(ref: string, tip: CommitId, prerequisite: CommitId = base): Promise<string> {
  await git.run([`--git-dir=${work}`, 'update-ref', ref, tip], { signal });
  const path = join(root, `${String(Math.random()).slice(2)}.bundle`);
  await git.run(
    [`--git-dir=${work}`, 'bundle', 'create', '--quiet', path, ref, `^${prerequisite}`],
    {
      signal,
    },
  );
  return path;
}

function branches(overrides: Partial<RunBranchDeps> = {}) {
  return createRunBranches({
    git,
    reposDir,
    tempDir,
    slots: createGitSlots(2),
    limits: { timeoutMs: 30_000, maxCommits: 10 },
    log: silentLog,
    ...overrides,
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-run-branches-int-'));
  reposDir = join(root, 'repos');
  tempDir = join(root, 'temp');
  work = join(root, 'work.git');
  await mkdir(tempDir);
  const orgId = OrgId.generate(ids);
  const projectId = ProjectId.generate(ids);
  gitDir = repositoryPath(reposDir, orgId, projectId);
  await mkdir(gitDir, { recursive: true });
  await git.run(['init', '--bare', '--quiet', '--initial-branch=main', gitDir], { signal });
  await git.run(['init', '--bare', '--quiet', '--initial-branch=main', work], { signal });
  base = await commitFiles(gitDir, { 'README.md': 'Example\n' }, []);
  await git.run([`--git-dir=${gitDir}`, 'update-ref', 'refs/heads/main', base], { signal });
  await git.run(
    [`--git-dir=${work}`, 'fetch', '--quiet', gitDir, 'refs/heads/main:refs/heads/main'],
    {
      signal,
    },
  );
  const fencingToken = parseFencingToken(1);
  if (!fencingToken.ok) {
    throw new Error('Expected a valid fencing token.');
  }
  job = {
    id: StageJobId.generate(ids),
    orgId,
    projectId,
    subject: { kind: 'ticket', ticketId: TicketId.generate(ids) },
    runId: RunId.generate(ids),
    stage: 'build',
    role: 'builder',
    engine: null,
    contractVersion: null,
    limits: null,
    takeBackAtEpochMs: null,
    attempt: 1,
    baseCommit: base,
    baseRunId: null,
    queuedAtEpochMs: 1_800_000_000_000,
    status: 'leased',
    lease: {
      status: 'held',
      leaseId: LeaseId.generate(ids),
      holder: RunnerId.generate(ids),
      fencingToken: fencingToken.value,
      expiresAtEpochMs: 1_800_000_030_000,
    },
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function refsOf(repo: string): Promise<string> {
  return git.run([`--git-dir=${repo}`, 'for-each-ref', '--format=%(refname) %(objectname)'], {
    signal,
  });
}

describe('importing a run’s branch', () => {
  it('writes the job’s branch at the pushed tip, and nothing else', async () => {
    const tip = await commitFiles(work, { 'src/greeting.js': 'export {};\n' }, [base]);
    const bundle = await aBundle(runBranchRef(job), tip);

    expect(await branches().importBundle(job, bundle, signal)).toEqual({
      kind: 'imported',
      commit: tip,
    });
    expect(await refsOf(gitDir)).toBe(
      `refs/heads/crewboard/${ticketIdOf(job)}/${job.runId} ${tip}\nrefs/heads/main ${base}\n`,
    );
    expect(await branches().tipOf(job, signal)).toBe(tip);
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('answers no tip for a run that has pushed nothing', async () => {
    expect(await branches().tipOf(job, signal)).toBeUndefined();
  });

  it('replaces the branch when the lease’s holder pushes again', async () => {
    const first = await commitFiles(work, { 'a.txt': 'a\n' }, [base]);
    await branches().importBundle(job, await aBundle(runBranchRef(job), first), signal);
    const second = await commitFiles(work, { 'b.txt': 'b\n' }, [base]);

    expect(
      await branches().importBundle(job, await aBundle(runBranchRef(job), second), signal),
    ).toEqual({
      kind: 'imported',
      commit: second,
    });
    expect(await branches().tipOf(job, signal)).toBe(second);
  });

  it.each([
    ['main', 'refs/heads/main'],
    ['another run’s branch', `refs/heads/crewboard/${String(TicketId.generate(ids))}/x`],
    ['a tag', 'refs/tags/v1'],
  ])('refuses a bundle that carries %s, writing nothing', async (_name, ref) => {
    const tip = await commitFiles(work, { 'a.txt': 'a\n' }, [base]);
    const before = await refsOf(gitDir);

    const answer = await branches().importBundle(job, await aBundle(ref, tip), signal);

    expect(answer).toMatchObject({ kind: 'refused' });
    expect(await refsOf(gitDir)).toBe(before);
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('refuses a branch that is not built on the base commit, or adds a merge', async () => {
    const other = await commitFiles(work, { 'other.txt': 'other\n' }, []);
    const unrelated = await commitFiles(work, { 'a.txt': 'a\n' }, [other]);
    expect(
      await branches().importBundle(
        job,
        await aBundle(runBranchRef(job), unrelated, other),
        signal,
      ),
    ).toMatchObject({ kind: 'refused', message: expect.stringContaining('base commit') as string });

    const side = await commitFiles(work, { 'b.txt': 'b\n' }, [base]);
    const merge = await commitFiles(work, { 'c.txt': 'c\n' }, [side, base]);
    expect(
      await branches().importBundle(job, await aBundle(runBranchRef(job), merge), signal),
    ).toMatchObject({ kind: 'refused', message: expect.stringContaining('merge') as string });
    expect(await branches().tipOf(job, signal)).toBeUndefined();
  });

  it('refuses commits by anyone but crewboard', async () => {
    const tip = await commitFiles(work, { 'a.txt': 'a\n' }, [base], {
      GIT_AUTHOR_NAME: 'Someone Else',
      GIT_AUTHOR_EMAIL: 'someone@example.com',
    });

    expect(
      await branches().importBundle(job, await aBundle(runBranchRef(job), tip), signal),
    ).toMatchObject({ kind: 'refused', message: expect.stringContaining('crewboard') as string });
    expect(await branches().tipOf(job, signal)).toBeUndefined();
  });

  it('refuses a new or moved submodule, and leaves alone one the project has', async () => {
    const [first, second] = ['c0ffee', 'decade'].map((start) => start.padEnd(40, '0'));
    /** A commit on `parent` whose tree is a file and the gitlink `sub`. */
    const withSubmodule = async (repo: string, sub: string, parent: CommitId, file: string) => {
      const index = join(root, `index-${String(Math.random()).slice(2)}`);
      const run = (...args: string[]) =>
        git.run([`--git-dir=${repo}`, ...args], { signal, env: { GIT_INDEX_FILE: index } });
      const blob = (await run('hash-object', '-w', await writeTemp(file))).trim();
      await run('update-index', '--add', '--cacheinfo', `100644,${blob},a.txt`);
      await run('update-index', '--add', '--cacheinfo', `160000,${sub},sub`);
      const tree = (await run('write-tree')).trim();
      return commitId(await run('commit-tree', tree, '-m', 'Example commit', '-p', parent));
    };
    const refused = {
      kind: 'refused',
      message: expect.stringContaining('submodule') as string,
    };
    const added = await withSubmodule(work, String(first), base, 'a\n');
    expect(
      await branches().importBundle(job, await aBundle(runBranchRef(job), added), signal),
    ).toMatchObject(refused);

    // A project that already has the submodule, as an imported one may.
    const owned = await withSubmodule(gitDir, String(first), base, 'a\n');
    await git.run([`--git-dir=${gitDir}`, 'update-ref', 'refs/heads/main', owned], { signal });
    await git.run([`--git-dir=${work}`, 'fetch', '--quiet', gitDir, 'refs/heads/main'], { signal });
    const later = { ...job, baseCommit: owned };
    const moved = await withSubmodule(work, String(second), owned, 'a\n');
    expect(
      await branches().importBundle(later, await aBundle(runBranchRef(job), moved, owned), signal),
    ).toMatchObject(refused);
    const kept = await withSubmodule(work, String(first), owned, 'b\n');
    expect(
      await branches().importBundle(later, await aBundle(runBranchRef(job), kept, owned), signal),
    ).toEqual({ kind: 'imported', commit: kept });
  });

  it('refuses more commits than the limit, and a file that is not a bundle', async () => {
    let tip = base;
    for (let n = 0; n < 3; n += 1) {
      tip = await commitFiles(work, { [`f${String(n)}.txt`]: `${String(n)}\n` }, [tip]);
    }
    const limited = branches({ limits: { timeoutMs: 30_000, maxCommits: 2 } });
    expect(
      await limited.importBundle(job, await aBundle(runBranchRef(job), tip), signal),
    ).toMatchObject({ kind: 'refused', message: expect.stringContaining('more than 2') as string });

    const notABundle = join(root, 'not-a.bundle');
    await writeFile(notABundle, 'example bytes');
    expect(await branches().importBundle(job, notABundle, signal)).toMatchObject({
      kind: 'refused',
    });
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('answers busy when every git slot is taken, and timed out when stopped', async () => {
    const tip = await commitFiles(work, { 'a.txt': 'a\n' }, [base]);
    const bundle = await aBundle(runBranchRef(job), tip);
    const slots = createGitSlots(1);
    const release = slots.tryAcquire();
    expect(await branches({ slots }).importBundle(job, bundle, signal)).toEqual({ kind: 'busy' });
    release?.();

    const expired = new AbortController();
    expired.abort(new DOMException('The build ran too long.', 'TimeoutError'));
    expect(
      await branches({ timeoutSignal: () => expired.signal }).importBundle(job, bundle, signal),
    ).toEqual({ kind: 'timed-out' });
    expect(await readdir(tempDir)).toEqual([]);
    expect(await branches().tipOf(job, signal)).toBeUndefined();
  });
});

describe('writeRunBranch, the server’s only write to a project repository', () => {
  it.each([
    'refs/heads/main',
    'refs/heads/crewboard',
    'refs/heads/crewboard/',
    'refs/heads/crewboard/../main',
    'refs/heads/crewboardx/a',
    'refs/tags/crewboard/a',
    'HEAD',
    'main',
  ])('refuses to write %s, before running git', async (ref) => {
    const before = await refsOf(gitDir);
    await expect(
      writeRunBranch(
        git,
        { gitDir, ref, source: work, sourceRef: 'refs/heads/main', tip: base },
        signal,
      ),
    ).rejects.toBeInstanceOf(RefNotWritable);
    expect(await refsOf(gitDir)).toBe(before);
  });

  it('writes a ref under refs/heads/crewboard/', async () => {
    const tip = await commitFiles(work, { 'a.txt': 'a\n' }, [base]);
    await git.run([`--git-dir=${work}`, 'update-ref', 'refs/heads/topic', tip], { signal });

    await writeRunBranch(
      git,
      {
        gitDir,
        ref: 'refs/heads/crewboard/example/run',
        source: work,
        sourceRef: 'refs/heads/topic',
        tip,
      },
      signal,
    );

    expect(await refsOf(gitDir)).toContain(`refs/heads/crewboard/example/run ${tip}`);
  });
});
