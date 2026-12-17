import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { GitFailed, repositoryPath, type Git, type GitRunOptions } from '@crewboard/git';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bundleStream,
  createRepositoryBundler,
  type BundleBuild,
  type BundleRequest,
  type BuiltBundle,
} from './bundles.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(11),
);

function commit(value: string): CommitId {
  const parsed = parseCommitId(value);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

const baseCommit = commit('a'.repeat(40));
const bundleBytes = 'example bundle bytes\n'.repeat(1000);

/**
 * A git that answers the bundler's commands without running git. A bundle build writes its file,
 * then waits on `held` while it is set, stopping like real git when its signal aborts.
 */
function aFakeGit() {
  const fake = {
    commands: [] as string[],
    held: undefined as Promise<void> | undefined,
    baseOnMain: true,
    bundleFails: false,
    git: {
      run: async (args: readonly string[], { signal }: GitRunOptions): Promise<string> => {
        const command = args.find((arg) => !arg.startsWith('-')) ?? '';
        fake.commands.push(command);
        if (command === 'merge-base' && !fake.baseOnMain) {
          throw new GitFailed(command, 1, '');
        }
        if (command === 'bundle') {
          await writeFile(args.at(-2) ?? '', bundleBytes);
          if (fake.bundleFails) {
            throw new GitFailed(command, 128, 'fatal: example failure');
          }
          if (fake.held !== undefined) {
            const aborted = new Promise<never>((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                reject(signal.reason as Error);
              });
            });
            await Promise.race([fake.held, aborted]);
          }
        }
        return '';
      },
    } satisfies Git,
  };
  return fake;
}

let root: string;
let reposDir: string;
let tempDir: string;
let request: BundleRequest;
const warnings: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-bundles-test-'));
  reposDir = join(root, 'repos');
  tempDir = join(root, 'temp');
  await mkdir(tempDir);
  request = {
    orgId: OrgId.generate(ids),
    projectId: ProjectId.generate(ids),
    baseCommit,
    baseBranch: null,
  };
  await mkdir(repositoryPath(reposDir, request.orgId, request.projectId), { recursive: true });
  warnings.length = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function aBundler(
  fake: ReturnType<typeof aFakeGit>,
  options: { readonly maxConcurrentBuilds?: number; readonly timeout?: AbortController } = {},
) {
  return createRepositoryBundler({
    git: fake.git,
    reposDir,
    tempDir,
    limits: { maxConcurrentBuilds: options.maxConcurrentBuilds ?? 2, buildTimeoutMs: 60_000 },
    timeoutSignal: () => (options.timeout ?? new AbortController()).signal,
    log: {
      warn: (_fields, message) => {
        warnings.push(message);
      },
    },
  });
}

const leftovers = () => readdir(tempDir);

function builtBundle(build: BundleBuild): BuiltBundle {
  if (build.kind !== 'built') {
    throw new Error(`Expected a built bundle, got ${build.kind}.`);
  }
  return build.bundle;
}

describe('createRepositoryBundler', () => {
  it('bundles main once it holds the base commit, in a folder of the server’s temp folder', async () => {
    const fake = aFakeGit();
    const bundle = builtBundle(await aBundler(fake).build(request, new AbortController().signal));

    expect(fake.commands).toEqual(['cat-file', 'merge-base', 'bundle']);
    expect(bundle.path.startsWith(tempDir)).toBe(true);
    expect(bundle.sizeBytes).toBe(bundleBytes.length);
    await bundle.dispose();
    expect(await leftovers()).toEqual([]);
  });

  it('answers that the base commit is unavailable, leaving nothing behind', async () => {
    const fake = aFakeGit();
    fake.baseOnMain = false;
    expect(await aBundler(fake).build(request, new AbortController().signal)).toEqual({
      kind: 'base-commit-unavailable',
    });
    expect(fake.commands).not.toContain('bundle');
    expect(await leftovers()).toEqual([]);
  });

  it('refuses a project without a repository as a fault, not an answer', async () => {
    const other = { ...request, projectId: ProjectId.generate(ids) };
    await expect(aBundler(aFakeGit()).build(other, new AbortController().signal)).rejects.toThrow(
      'has no repository',
    );
  });

  it('removes the bundle when git fails', async () => {
    const fake = aFakeGit();
    fake.bundleFails = true;
    await expect(aBundler(fake).build(request, new AbortController().signal)).rejects.toThrow(
      GitFailed,
    );
    expect(await leftovers()).toEqual([]);
  });

  describe('the cap', () => {
    it('builds at most the configured number at once, refusing the next as busy', async () => {
      const fake = aFakeGit();
      let release = () => {};
      fake.held = new Promise((resolve) => {
        release = resolve;
      });
      const bundler = aBundler(fake);
      const signal = new AbortController().signal;
      const first = bundler.build(request, signal);
      const second = bundler.build(request, signal);
      await expect
        .poll(() => fake.commands.filter((command) => command === 'bundle').length)
        .toBe(2);

      expect(await bundler.build(request, signal)).toEqual({ kind: 'busy' });

      release();
      const built = await Promise.all([first, second]);
      // A finished build frees its slot, even while its bundle is still being downloaded.
      const third = await bundler.build(request, signal);
      expect(third.kind).toBe('built');
      await Promise.all([...built, third].map((build) => builtBundle(build).dispose()));
      expect(await leftovers()).toEqual([]);
    });

    it('frees a slot when a build fails', async () => {
      const fake = aFakeGit();
      fake.bundleFails = true;
      const bundler = aBundler(fake, { maxConcurrentBuilds: 1 });
      const signal = new AbortController().signal;
      await expect(bundler.build(request, signal)).rejects.toThrow(GitFailed);
      fake.bundleFails = false;
      await builtBundle(await bundler.build(request, signal)).dispose();
    });
  });

  describe('the timeout', () => {
    it('stops git, answers timed out and removes the bundle', async () => {
      const fake = aFakeGit();
      fake.held = new Promise(() => {});
      const timeout = new AbortController();
      const bundler = aBundler(fake, { maxConcurrentBuilds: 1, timeout });
      const build = bundler.build(request, new AbortController().signal);
      await expect.poll(() => fake.commands).toContain('bundle');

      timeout.abort(new DOMException('The build took too long.', 'TimeoutError'));

      expect(await build).toEqual({ kind: 'timed-out' });
      expect(await leftovers()).toEqual([]);
      // The timed-out build no longer holds its slot.
      fake.held = undefined;
      await builtBundle(await bundler.build(request, new AbortController().signal)).dispose();
    });

    it('passes on a request that was cancelled, rather than calling it a timeout', async () => {
      const fake = aFakeGit();
      fake.held = new Promise(() => {});
      const cancel = new AbortController();
      const build = aBundler(fake).build(request, cancel.signal);
      await expect.poll(() => fake.commands).toContain('bundle');

      cancel.abort(new Error('The client went away.'));

      await expect(build).rejects.toThrow('The client went away.');
      expect(await leftovers()).toEqual([]);
    });
  });
});

describe('bundleStream', () => {
  async function aBuiltBundle(): Promise<BuiltBundle> {
    return builtBundle(await aBundler(aFakeGit()).build(request, new AbortController().signal));
  }

  it('removes the bundle after its last byte is read', async () => {
    const stream = bundleStream(await aBuiltBundle());
    let read = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      read += chunk;
    });
    await finished(stream);
    expect(read).toBe(bundleBytes);
    await expect.poll(leftovers).toEqual([]);
  });

  it('removes the bundle when the download is cut off partway', async () => {
    const stream = bundleStream(await aBuiltBundle());
    stream.once('readable', () => {
      stream.read(16);
      // What the server does to the source stream when the client disconnects.
      stream.destroy();
    });
    await expect.poll(leftovers).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('removes the bundle when reading it fails', async () => {
    const bundle = await aBuiltBundle();
    await rm(bundle.path);
    const stream = bundleStream(bundle);
    stream.resume();
    await expect(finished(stream)).rejects.toThrow();
    await expect.poll(leftovers).toEqual([]);
  });

  it('removes the bundle only once, however often it is disposed', async () => {
    const bundle = await aBuiltBundle();
    await Promise.all([bundle.dispose(), bundle.dispose()]);
    expect(await leftovers()).toEqual([]);
    expect(warnings).toEqual([]);
  });
});
