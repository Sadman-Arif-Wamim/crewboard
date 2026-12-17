// The bundler against real git and a real repository: what a runner fetches must clone, hold the
// base commit, and leave nothing in the server's temporary folder.
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { createGit, repositoryPath, type Git } from '@crewboard/git';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bundleStream,
  checkRepositoriesReadable,
  createRepositoryBundler,
  type BundleRequest,
} from './bundles.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(12),
);
const git: Git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;

function commit(value: string): CommitId {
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
let orgId: OrgId;
let projectId: ProjectId;

/** Commits an empty tree on `ref`, on top of `parent` if given, and returns the commit. */
async function commitOn(ref: string, message: string, parent?: CommitId): Promise<CommitId> {
  const tree = await git.run([`--git-dir=${gitDir}`, 'write-tree'], {
    env: { GIT_INDEX_FILE: join(root, 'index') },
    signal,
  });
  const created = commit(
    await git.run(
      [
        `--git-dir=${gitDir}`,
        'commit-tree',
        tree.trim(),
        '-m',
        message,
        ...(parent === undefined ? [] : ['-p', parent]),
      ],
      { signal },
    ),
  );
  await git.run([`--git-dir=${gitDir}`, 'update-ref', ref, created], { signal });
  return created;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-bundles-int-'));
  reposDir = join(root, 'repos');
  tempDir = join(root, 'temp');
  await mkdir(tempDir);
  orgId = OrgId.generate(ids);
  projectId = ProjectId.generate(ids);
  gitDir = repositoryPath(reposDir, orgId, projectId);
  await mkdir(gitDir, { recursive: true });
  await git.run(['init', '--bare', '--quiet', '--initial-branch=main', gitDir], { signal });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const bundler = () =>
  createRepositoryBundler({
    git,
    reposDir,
    tempDir,
    limits: { maxConcurrentBuilds: 2, buildTimeoutMs: 30_000 },
    log: { warn: () => {} },
  });

describe('createRepositoryBundler with real git', () => {
  it('bundles main so that a clone holds the base commit', async () => {
    const first = await commitOn('refs/heads/main', 'first');
    const base = await commitOn('refs/heads/main', 'second', first);
    await commitOn('refs/heads/main', 'third', base);
    const request: BundleRequest = { orgId, projectId, baseCommit: base, baseBranch: null };

    const build = await bundler().build(request, signal);
    if (build.kind !== 'built') {
      throw new Error(`Expected a bundle, got ${build.kind}.`);
    }
    const clone = join(root, 'clone.git');
    await git.run(['init', '--bare', '--quiet', clone], { signal });
    await git.run(
      [
        `--git-dir=${clone}`,
        'fetch',
        '--quiet',
        build.bundle.path,
        'refs/heads/main:refs/heads/main',
      ],
      { signal },
    );
    await git.run([`--git-dir=${clone}`, 'cat-file', '-e', `${base}^{commit}`], { signal });
    await build.bundle.dispose();
    expect(await readdir(tempDir)).toEqual([]);
  });

  it('answers unavailable for a commit that is not on main, or not in the repository', async () => {
    const main = await commitOn('refs/heads/main', 'first');
    const elsewhere = await commitOn('refs/heads/elsewhere', 'off main');
    for (const baseCommit of [elsewhere, commit('b'.repeat(40))]) {
      const request = { orgId, projectId, baseCommit, baseBranch: null };
      expect(await bundler().build(request, signal)).toEqual({ kind: 'base-commit-unavailable' });
    }
    expect(main).not.toBe(elsewhere);
    expect(await readdir(tempDir)).toEqual([]);
  });
});

describe('a job that continues from an earlier run', () => {
  const baseBranch = 'crewboard/example-ticket/example-run';

  it('gets main and that run’s branch, and no other run’s', async () => {
    const main = await commitOn('refs/heads/main', 'first');
    const built = await commitOn(`refs/heads/${baseBranch}`, 'built', main);
    await commitOn('refs/heads/crewboard/example-ticket/other-run', 'other', main);

    const build = await bundler().build(
      { orgId, projectId, baseCommit: built, baseBranch },
      signal,
    );
    if (build.kind !== 'built') {
      throw new Error(`Expected a bundle, got ${build.kind}.`);
    }
    const heads = await git.run(['bundle', 'list-heads', build.bundle.path], { signal });
    expect(heads.trim().split('\n').sort()).toEqual(
      [`${main} refs/heads/main`, `${built} refs/heads/${baseBranch}`].sort(),
    );
    await build.bundle.dispose();
  });

  it('answers unavailable for a commit of another run, or a branch that is gone', async () => {
    const main = await commitOn('refs/heads/main', 'first');
    await commitOn(`refs/heads/${baseBranch}`, 'built', main);
    const other = await commitOn('refs/heads/crewboard/example-ticket/other-run', 'other', main);
    for (const request of [
      { baseCommit: other, baseBranch },
      { baseCommit: main, baseBranch: 'crewboard/example-ticket/no-run' },
    ]) {
      expect(await bundler().build({ orgId, projectId, ...request }, signal)).toEqual({
        kind: 'base-commit-unavailable',
      });
    }
  });
});

describe('checkRepositoriesReadable', () => {
  it('returns git’s version for a readable folder', async () => {
    const checked = await checkRepositoriesReadable({ git, dir: reposDir }, signal);
    expect(checked.ok && checked.value).toMatch(/^git version /);
  });

  it('refuses a folder that does not exist', async () => {
    expect(
      await checkRepositoriesReadable({ git, dir: join(root, 'missing') }, signal),
    ).toMatchObject({ ok: false, error: { kind: 'not-readable' } });
  });
});

describe('a bundle download cut off partway', () => {
  it('removes the bundle once the server notices the client has gone', async () => {
    const main = await commitOn('refs/heads/main', 'first');
    // git writes the bundle; this one is large enough that the download cannot finish at once.
    const largeBundleGit: Git = {
      run: async (args, options) => {
        if (args.includes('bundle')) {
          await writeFile(args.at(-2) ?? '', Buffer.alloc(16 * 1024 * 1024, 1));
          return '';
        }
        return git.run(args, options);
      },
    };
    const bundles = createRepositoryBundler({
      git: largeBundleGit,
      reposDir,
      tempDir,
      limits: { maxConcurrentBuilds: 2, buildTimeoutMs: 30_000 },
      log: { warn: () => {} },
    });
    const app = fastify();
    app.get('/bundle', async (_request, reply) => {
      const build = await bundles.build(
        { orgId, projectId, baseCommit: main, baseBranch: null },
        signal,
      );
      if (build.kind !== 'built') {
        throw new Error(`Expected a bundle, got ${build.kind}.`);
      }
      return reply.type('application/x-git-bundle').send(bundleStream(build.bundle));
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      // Safe: a server listening on TCP has an AddressInfo address.
      const { port } = app.server.address() as AddressInfo;
      await new Promise<void>((resolve, reject) => {
        const request = get({ host: '127.0.0.1', port, path: '/bundle' }, (response) => {
          response.once('data', () => {
            // The client goes away after the first chunk, as a runner that is stopped would.
            request.destroy();
            resolve();
          });
        });
        request.once('error', (error) => {
          if (!request.destroyed) {
            reject(error);
          }
        });
      });
      await expect.poll(() => readdir(tempDir), { timeout: 10_000 }).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
