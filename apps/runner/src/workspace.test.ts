// The workspace module's naming and cleanup, against a fake git that records what it is asked to
// run. The real-git test, workspace.int.test.ts, checks that git does what these arguments say.
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCommitId } from '@crewboard/domain';
import { GitFailed, type Git } from '@crewboard/git';
import { OrgId, ProjectId, RunId, StageJobId, TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BaseCommitMissing, createWorkspaces, runBranch, type WorkspaceJob } from './workspace.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(23),
);
const signal = new AbortController().signal;

function aJob(): WorkspaceJob {
  const baseCommit = parseCommitId('c0ffee'.padEnd(40, '0'));
  if (!baseCommit.ok) {
    throw new Error(baseCommit.error.message);
  }
  return {
    id: StageJobId.generate(ids),
    orgId: OrgId.generate(ids),
    projectId: ProjectId.generate(ids),
    subjectId: TicketId.generate(ids),
    runId: RunId.generate(ids),
    baseCommit: baseCommit.value,
    baseRunId: null,
  };
}

/** A git that records every call; `answer` decides what a call prints or throws. */
function aFakeGit(answer: (args: readonly string[]) => string = () => '') {
  const calls: (readonly string[])[] = [];
  const git: Git = {
    run: (args) => {
      calls.push(args);
      try {
        return Promise.resolve(answer(args));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
  return { git, calls };
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'crewboard-workspace-test-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('runBranch', () => {
  it('names a run’s branch after its ticket and run', () => {
    const job = aJob();
    expect(runBranch(job.subjectId, job.runId)).toBe(`crewboard/${job.subjectId}/${job.runId}`);
  });
});

describe('createWorkspaces', () => {
  it('keeps downloads, caches and workspaces in their own folders of the data dir', async () => {
    const job = aJob();
    const { git, calls } = aFakeGit((args) =>
      args.includes('--absolute-git-dir') ? '/example/worktree-git-dir\n' : '',
    );
    const workspaces = createWorkspaces({ git, dataDir });

    expect(workspaces.downloadPath(job)).toBe(join(dataDir, 'downloads', `${job.id}.bundle`));
    const workspace = await workspaces.create(job, signal);

    const gitDir = join(dataDir, 'repositories', job.orgId, `${job.projectId}.git`);
    expect(workspace).toEqual({
      path: join(dataDir, 'workspaces', job.id),
      branch: runBranch(job.subjectId, job.runId),
      gitDir: '/example/worktree-git-dir',
      pipelineCommit: job.baseCommit,
    });
    expect(calls.at(-1)).toEqual(['rev-parse', '--absolute-git-dir']);
    expect(calls.at(-2)).toEqual([
      `--git-dir=${gitDir}`,
      'worktree',
      'add',
      '--quiet',
      '-B',
      workspace.branch,
      workspace.path,
      job.baseCommit,
    ]);
    expect(calls).toContainEqual([
      `--git-dir=${gitDir}`,
      'fetch',
      '--quiet',
      '--no-tags',
      workspaces.downloadPath(job),
      '+refs/heads/main:refs/crewboard/main',
    ]);
  });

  it('refuses a bundle without the base commit, before adding a worktree', async () => {
    const { git, calls } = aFakeGit((args) => {
      if (args.includes('cat-file')) {
        throw new GitFailed('cat-file', 1, '');
      }
      return '';
    });
    await expect(createWorkspaces({ git, dataDir }).create(aJob(), signal)).rejects.toThrow(
      BaseCommitMissing,
    );
    expect(calls.some((args) => args.includes('worktree'))).toBe(false);
  });

  it('removes the job’s worktree, its branch and its download, and only those', async () => {
    const job = aJob();
    const branch = runBranch(job.subjectId, job.runId);
    const other = runBranch(job.subjectId, RunId.generate(ids));
    const { git, calls } = aFakeGit((args) =>
      args.includes('for-each-ref') ? `${other}\n${branch}\n` : '',
    );
    const workspaces = createWorkspaces({ git, dataDir });
    const gitDir = join(dataDir, 'repositories', job.orgId, `${job.projectId}.git`);
    await mkdir(gitDir, { recursive: true });
    await mkdir(join(dataDir, 'workspaces', job.id), { recursive: true });
    await mkdir(join(dataDir, 'downloads'));
    await writeFile(workspaces.downloadPath(job), 'bundle');

    await workspaces.remove(job, signal);

    expect(await readdir(join(dataDir, 'workspaces'))).toEqual([]);
    expect(await readdir(join(dataDir, 'downloads'))).toEqual([]);
    expect(calls).toContainEqual([`--git-dir=${gitDir}`, 'worktree', 'prune']);
    expect(calls).toContainEqual([`--git-dir=${gitDir}`, 'branch', '--delete', '--force', branch]);
    // Removing twice is fine: a job may end after its workspace failed partway.
    await expect(workspaces.remove(job, signal)).resolves.toBeUndefined();
  });

  it('removes a leftover folder that git does not know as a worktree', async () => {
    const job = aJob();
    const { git } = aFakeGit((args) => {
      if (args.includes('remove')) {
        throw new GitFailed('worktree', 128, 'is not a working tree');
      }
      return '';
    });
    await mkdir(join(dataDir, 'repositories', job.orgId, `${job.projectId}.git`), {
      recursive: true,
    });
    await mkdir(join(dataDir, 'workspaces', job.id), { recursive: true });
    await createWorkspaces({ git, dataDir }).remove(job, signal);
    expect(await readdir(join(dataDir, 'workspaces'))).toEqual([]);
  });

  it('sweeps an empty data dir without running git', async () => {
    const { git, calls } = aFakeGit();
    expect(await createWorkspaces({ git, dataDir }).sweep(signal)).toEqual({
      workspaces: 0,
      downloads: 0,
      branches: 0,
    });
    expect(calls).toEqual([]);
  });

  it('sweeps what a previous run left: workspaces, downloads, scratch and run branches', async () => {
    const job = aJob();
    const leftover = runBranch(job.subjectId, job.runId);
    const { git, calls } = aFakeGit((args) =>
      args.includes('for-each-ref') ? `${leftover}\n` : '',
    );
    const gitDir = join(dataDir, 'repositories', job.orgId, `${job.projectId}.git`);
    await mkdir(gitDir, { recursive: true });
    await mkdir(join(dataDir, 'repositories', '.tmp', 'init-1'), { recursive: true });
    await mkdir(join(dataDir, 'workspaces', job.id), { recursive: true });
    await mkdir(join(dataDir, 'downloads'));
    await writeFile(join(dataDir, 'downloads', `${job.id}.bundle`), 'partial');

    const report = await createWorkspaces({ git, dataDir }).sweep(signal);

    expect(report).toEqual({ workspaces: 1, downloads: 1, branches: 1 });
    expect(await readdir(dataDir)).toEqual(['repositories']);
    expect(await readdir(join(dataDir, 'repositories'))).toEqual([job.orgId]);
    expect(calls).toEqual([
      [`--git-dir=${gitDir}`, 'worktree', 'prune'],
      [
        `--git-dir=${gitDir}`,
        'for-each-ref',
        '--format=%(refname:lstrip=2)',
        'refs/heads/crewboard/',
      ],
      [`--git-dir=${gitDir}`, 'branch', '--delete', '--force', leftover],
    ]);
  });
});
