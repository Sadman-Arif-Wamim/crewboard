// Workspaces against real git: a bundle like the server's is fetched into the cache, each job
// gets a checkout of its base commit on its run's branch, and ending a job or restarting the
// runner leaves nothing behind.
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { createGit, type Git } from '@crewboard/git';
import { OrgId, ProjectId, RunId, StageJobId, TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BaseCommitMissing, createWorkspaces, type WorkspaceJob } from './workspace.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(31),
);
const git: Git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;

let root: string;
let source: string;
let dataDir: string;
const orgId = OrgId.generate(ids);
const projectId = ProjectId.generate(ids);

/** Commits `content` as `README.md` on the source repository's main; answers the commit. */
async function commitReadme(content: string): Promise<CommitId> {
  await writeFile(join(source, 'README.md'), content);
  await git.run(['-C', source, 'add', 'README.md'], { signal });
  await git.run(['-C', source, 'commit', '--quiet', '-m', content], { signal });
  const parsed = parseCommitId(
    (await git.run(['-C', source, 'rev-parse', 'HEAD'], { signal })).trim(),
  );
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

function aJob(baseCommit: CommitId): WorkspaceJob {
  return {
    id: StageJobId.generate(ids),
    orgId,
    projectId,
    subjectId: TicketId.generate(ids),
    runId: RunId.generate(ids),
    baseCommit,
    baseRunId: null,
  };
}

/** Writes the source's main to the job's download path, as the runner's download would. */
async function download(workspaces: ReturnType<typeof createWorkspaces>, job: WorkspaceJob) {
  await mkdir(join(dataDir, 'downloads'), { recursive: true });
  await git.run(
    ['-C', source, 'bundle', 'create', '--quiet', workspaces.downloadPath(job), 'refs/heads/main'],
    { signal },
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const branchesOf = async (gitDir: string) =>
  (await git.run([`--git-dir=${gitDir}`, 'branch', '--format=%(refname:short)'], { signal }))
    .split('\n')
    .filter((name) => name !== '');

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-workspace-int-'));
  source = join(root, 'source');
  dataDir = join(root, 'data');
  await git.run(['init', '--quiet', '--initial-branch=main', source], { signal });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspaces with real git', () => {
  it('checks out the base commit on the run’s branch, and removes it all when the job ends', async () => {
    const first = await commitReadme('first');
    await commitReadme('second');
    const workspaces = createWorkspaces({ git, dataDir });
    const job = aJob(first);
    await download(workspaces, job);

    const workspace = await workspaces.create(job, signal);

    expect(await readFile(join(workspace.path, 'README.md'), 'utf8')).toBe('first');
    expect(
      (await git.run(['-C', workspace.path, 'branch', '--show-current'], { signal })).trim(),
    ).toBe(workspace.branch);
    expect((await git.run(['-C', workspace.path, 'rev-parse', 'HEAD'], { signal })).trim()).toBe(
      first,
    );
    expect(workspace.gitDir).toBe(
      (await git.run(['-C', workspace.path, 'rev-parse', '--absolute-git-dir'], { signal })).trim(),
    );
    // Compared as real paths: git writes Windows paths with forward slashes.
    expect(
      (await realpath(workspace.gitDir)).startsWith(await realpath(join(dataDir, 'repositories'))),
    ).toBe(true);

    await workspaces.remove(job, signal);

    const gitDir = join(dataDir, 'repositories', orgId, `${projectId}.git`);
    expect(await exists(workspace.path)).toBe(false);
    expect(await exists(workspaces.downloadPath(job))).toBe(false);
    expect(await branchesOf(gitDir)).toEqual([]);
    const worktrees = await git.run([`--git-dir=${gitDir}`, 'worktree', 'list', '--porcelain'], {
      signal,
    });
    expect(worktrees).not.toContain(job.id);
  });

  it('checks out an earlier run’s commit, and reads the pipeline where that work left main', async () => {
    const start = await commitReadme('first');
    const baseRunId = RunId.generate(ids);
    const job = { ...aJob(start), baseRunId };
    const branch = `crewboard/${job.subjectId}/${baseRunId}`;
    await git.run(['-C', source, 'switch', '--quiet', '--create', branch], { signal });
    const built = await commitReadme('built');
    await git.run(['-C', source, 'switch', '--quiet', 'main'], { signal });
    await commitReadme('moved on');
    const workspaces = createWorkspaces({ git, dataDir });
    const target = { ...job, baseCommit: built };
    await mkdir(join(dataDir, 'downloads'), { recursive: true });
    const bundle = ['bundle', 'create', '--quiet', workspaces.downloadPath(target)];
    await git.run(['-C', source, ...bundle, 'refs/heads/main', `refs/heads/${branch}`], { signal });

    const workspace = await workspaces.create(target, signal);

    expect(await readFile(join(workspace.path, 'README.md'), 'utf8')).toBe('built');
    expect(workspace.pipelineCommit).toBe(start);
    await workspaces.remove(target, signal);
    const gitDir = join(dataDir, 'repositories', orgId, `${projectId}.git`);
    expect(await branchesOf(gitDir)).toEqual([]);
  });

  it('keeps parallel jobs of one project apart, reusing the cache', async () => {
    const base = await commitReadme('base');
    const workspaces = createWorkspaces({ git, dataDir });
    const one = aJob(base);
    const two = aJob(base);
    await download(workspaces, one);
    await download(workspaces, two);

    const first = await workspaces.create(one, signal);
    const second = await workspaces.create(two, signal);
    await writeFile(join(first.path, 'README.md'), 'changed by one');

    expect(await readFile(join(second.path, 'README.md'), 'utf8')).toBe('base');
    expect(first.branch).not.toBe(second.branch);
  });

  it('gives every job the one shared folder, emptied by the sandbox before and after', async () => {
    const base = await commitReadme('base');
    const path = join(root, 'shared', 'job');
    await mkdir(path, { recursive: true });
    let emptied = 0;
    const shared = {
      path,
      empty: async () => {
        emptied += 1;
        for (const name of await readdir(path)) {
          await rm(join(path, name), { recursive: true });
        }
      },
    };
    const workspaces = createWorkspaces({ git, dataDir, shared });
    await writeFile(join(path, 'left-behind.txt'), 'example');
    for (const job of [aJob(base), aJob(base)]) {
      await download(workspaces, job);
      const workspace = await workspaces.create(job, signal);
      expect(workspace.path).toBe(path);
      expect((await readdir(path)).toSorted()).toEqual(['.git', 'README.md']);
      await workspaces.remove(job, signal);
      expect(await readdir(path)).toEqual([]);
    }
    expect(emptied).toBe(4);

    await writeFile(join(path, 'left-behind.txt'), 'example');
    expect(await workspaces.sweep(signal)).toMatchObject({ workspaces: 1, branches: 0 });
    expect(await readdir(path)).toEqual([]);
  });

  it('starts no job in a shared folder that could not be emptied', async () => {
    const base = await commitReadme('base');
    const path = join(root, 'shared');
    await mkdir(path);
    const shared = { path, empty: () => Promise.reject(new Error('Example: not emptied.')) };
    const workspaces = createWorkspaces({ git, dataDir, shared });
    const job = aJob(base);
    await download(workspaces, job);
    await expect(workspaces.create(job, signal)).rejects.toThrow('not emptied');
    expect(await readdir(path)).toEqual([]);
  });

  it('refuses a base commit the bundle does not hold', async () => {
    await commitReadme('on main');
    const workspaces = createWorkspaces({ git, dataDir });
    const job = aJob(await commitReadme('also on main'));
    await download(workspaces, job);
    await git.run(['-C', source, 'reset', '--quiet', '--hard', 'HEAD~1'], { signal });
    const missing = aJob(job.baseCommit);
    await download(workspaces, missing);
    await expect(workspaces.create(missing, signal)).rejects.toThrow(BaseCommitMissing);
  });

  it('sweeps a crashed runner’s workspaces and branches at startup', async () => {
    const base = await commitReadme('base');
    const crashed = createWorkspaces({ git, dataDir });
    const job = aJob(base);
    await download(crashed, job);
    await crashed.create(job, signal);

    const report = await createWorkspaces({ git, dataDir }).sweep(signal);

    expect(report).toEqual({ workspaces: 1, downloads: 1, branches: 1 });
    expect(await readdir(dataDir)).toEqual(['repositories']);
    expect(await branchesOf(join(dataDir, 'repositories', orgId, `${projectId}.git`))).toEqual([]);
    // The cache survives, so the next job fetches only what is new.
    const next = aJob(base);
    await download(crashed, next);
    await expect(crashed.create(next, signal)).resolves.toMatchObject({
      path: join(dataDir, 'workspaces', next.id),
    });
  });
});
