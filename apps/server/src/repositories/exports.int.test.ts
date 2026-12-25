// The exporter against real git: what a person downloads must verify and clone with its files.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGit, repositoryPath, type Git, type GitRunOptions } from '@crewboard/git';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRepositoryBundler } from './bundles.ts';
import { createRepositoryExporter, type ExportBuild, type ExportLimits } from './exports.ts';
import { createGitSlots, type GitSlots } from './git-slots.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(56),
);
const git: Git = createGit({ timeoutMs: 30_000, host: process.env });
const { signal } = new AbortController();
const log = { warn: () => undefined };
const runBranch = 'crewboard/example-ticket/example-run';

let root: string;
let tempDir: string;
let gitDir: string;
let project: { readonly orgId: OrgId; readonly projectId: ProjectId };

const run = async (...args: readonly string[]) => (await git.run(args, { signal })).trim();

/** Commits one file on `ref`, on top of `parent` if given, and returns the commit. */
async function commitOn(ref: string, file: string, parent?: string): Promise<string> {
  const tree = join(root, 'tree');
  await rm(tree, { recursive: true, force: true });
  await mkdir(tree);
  await writeFile(join(tree, file), `example ${file}`);
  const env = { GIT_INDEX_FILE: join(root, `index-${file}`) };
  const at = [`--git-dir=${gitDir}`, `--work-tree=${tree}`];
  await git.run([...at, 'add', '--all'], { cwd: tree, env, signal });
  const written = (await git.run([...at, 'write-tree'], { env, signal })).trim();
  const parents = parent === undefined ? [] : ['-p', parent];
  const commit = await run(`--git-dir=${gitDir}`, 'commit-tree', written, '-m', file, ...parents);
  await run(`--git-dir=${gitDir}`, 'update-ref', ref, commit);
  return commit;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-exports-'));
  tempDir = join(root, 'temp');
  await mkdir(tempDir);
  project = { orgId: OrgId.generate(ids), projectId: ProjectId.generate(ids) };
  gitDir = repositoryPath(join(root, 'repos'), project.orgId, project.projectId);
  await run('init', '--bare', '--quiet', '--initial-branch=main', gitDir);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const exporter = (slots: GitSlots, limits: Partial<ExportLimits> = {}, runner = git) =>
  createRepositoryExporter({
    ...{ git: runner, reposDir: join(root, 'repos'), tempDir, slots, log },
    limits: { buildTimeoutMs: 30_000, ...limits },
  });
function built(build: ExportBuild) {
  if (build.kind !== 'built') {
    throw new Error(`Expected a bundle, got ${build.kind}.`);
  }
  return build.bundle;
}
/** Verifies and clones a bundle as a person would, and answers the folder. */
async function cloned(path: string): Promise<string> {
  await run(`--git-dir=${gitDir}`, 'bundle', 'verify', '--quiet', path);
  const folder = join(root, 'clone');
  await run('clone', '--quiet', path, folder);
  return folder;
}

/** git whose `bundle create` waits until it is told to go on, or is stopped. */
function heldGit() {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const held = {
    builds: 0,
    letGo: () => {
      resolve(undefined);
    },
  };
  const runner: Git = {
    run: async (args: readonly string[], options: GitRunOptions) => {
      if (args.includes('bundle')) {
        held.builds += 1;
        await Promise.race([
          promise,
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => {
              reject(options.signal.reason as Error);
            });
          }),
        ]);
      }
      return git.run(args, options);
    },
  };
  return Object.assign(held, { runner });
}

describe('createRepositoryExporter', { timeout: 30_000 }, () => {
  it('builds a bundle of main alone, which clones with its files and history', async () => {
    const first = await commitOn('refs/heads/main', 'a.md');
    const tip = await commitOn('refs/heads/main', 'b.md', first);
    await commitOn(`refs/heads/${runBranch}`, 'c.md', tip);

    const bundle = built(
      await exporter(createGitSlots(1)).build({ ...project, runBranch: null }, signal),
    );
    const heads = await run('bundle', 'list-heads', bundle.path);
    expect(heads).toBe(`${tip} HEAD\n${tip} refs/heads/main`);
    const clone = await cloned(bundle.path);
    expect(await run('-C', clone, 'rev-list', 'HEAD')).toBe(`${tip}\n${first}`);
    expect(await run('-C', clone, 'branch', '--show-current')).toBe('main');
    expect(await readFile(join(clone, 'b.md'), 'utf8')).toBe('example b.md');
    await bundle.dispose();
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('builds a bundle of one run, which clones on the run’s branch', async () => {
    const base = await commitOn('refs/heads/main', 'a.md');
    const work = await commitOn(`refs/heads/${runBranch}`, 'c.md', base);

    const bundle = built(
      await exporter(createGitSlots(1)).build({ ...project, runBranch }, signal),
    );
    const clone = await cloned(bundle.path);
    expect(await run('-C', clone, 'rev-parse', 'HEAD')).toBe(work);
    expect(await run('-C', clone, 'branch', '--show-current')).toBe(runBranch);
    expect(await readFile(join(clone, 'c.md'), 'utf8')).toBe('example c.md');
    await bundle.dispose();
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('says so when the run has no branch', async () => {
    await commitOn('refs/heads/main', 'a.md');
    const build = exporter(createGitSlots(1)).build({ ...project, runBranch }, signal);
    expect(await build).toEqual({ kind: 'no-branch' });
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('gives a runner the only slot at once, and still finishes the download after it', async () => {
    const tip = await commitOn('refs/heads/main', 'a.md');
    const slots = createGitSlots(1);
    const held = heldGit();
    const download = exporter(slots, {}, held.runner).build(
      { ...project, runBranch: null },
      signal,
    );
    await expect.poll(() => held.builds).toBe(1);

    const bundler = createRepositoryBundler({
      ...{ git, reposDir: join(root, 'repos'), tempDir, slots, log },
      limits: { maxConcurrentBuilds: 1, buildTimeoutMs: 30_000 },
    });
    // Safe: git printed this commit's ID.
    const request = { ...project, baseCommit: tip as never, baseBranch: null };
    const forRunner = await bundler.build(request, signal);
    expect(forRunner.kind).toBe('built');

    await expect.poll(() => held.builds).toBe(2);
    held.letGo();
    const bundle = built(await download);
    expect(await run('bundle', 'list-heads', bundle.path)).toContain(`${tip} HEAD`);
  });

  it('is busy once runners have taken its slot too often, or never leave one', async () => {
    await commitOn('refs/heads/main', 'a.md');
    const slots = createGitSlots(1);
    const held = heldGit();
    const limits = { restarts: 1, slotWaitMs: 50 };
    const download = exporter(slots, limits, held.runner).build(
      { ...project, runBranch: null },
      signal,
    );
    await expect.poll(() => held.builds).toBe(1);
    const release = await slots.acquireForRunner();
    expect(await download).toEqual({ kind: 'busy' });
    release?.();
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('keeps only so many files for slow clients', async () => {
    await commitOn('refs/heads/main', 'a.md');
    const small = exporter(createGitSlots(2), { maxFiles: 1 });
    const request = { ...project, runBranch: null };
    const first = built(await small.build(request, signal));
    expect(await small.build(request, signal)).toEqual({ kind: 'busy' });
    await first.dispose();
    await built(await small.build(request, signal)).dispose();
  });

  it('stops git at the timeout, and when the client leaves', async () => {
    await commitOn('refs/heads/main', 'a.md');
    const slots = createGitSlots(1);
    const request = { ...project, runBranch: null };
    const slow = exporter(slots, { buildTimeoutMs: 50 }, heldGit().runner);
    expect(await slow.build(request, signal)).toEqual({ kind: 'timed-out' });

    const client = new AbortController();
    const held = heldGit();
    const left = exporter(slots, {}, held.runner).build(request, client.signal);
    await expect.poll(() => held.builds).toBe(1);
    client.abort(new Error('Example: the client left.'));
    await expect(left).rejects.toThrow('the client left');
    expect(slots.tryAcquire()).toBeDefined();
    expect(await readdir(tempDir)).toEqual([]);
  });
});
