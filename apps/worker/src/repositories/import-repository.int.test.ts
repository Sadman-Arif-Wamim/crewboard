import { access, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CommitId, ImportPhase } from '@crewboard/domain';
import { importUploadPath, repositoryPath } from '@crewboard/git';
import { ImportId, OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  aDeltaBomb,
  aSourceRepository,
  aTreeBomb,
  treeBody,
  type SourceRepository,
} from '../test-support/bundles.ts';
import { internet } from './clone-address.ts';
import {
  discardImportFiles,
  ImportFilesMissing,
  placeImport,
  prepareImport,
  type ImportTarget,
} from './import-repository.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(53),
);
const signal = () => AbortSignal.timeout(20_000);

let source: SourceRepository;
let reposDir: string;
let target: ImportTarget;
let phases: ImportPhase[];

beforeEach(async () => {
  source = await aSourceRepository();
  reposDir = await mkdtemp(join(tmpdir(), 'crewboard-import-'));
  target = {
    orgId: OrgId.generate(ids),
    projectId: ProjectId.generate(ids),
    importId: ImportId.generate(ids),
  };
  phases = [];
});

afterEach(async () => {
  await source.remove();
  await rm(reposDir, { recursive: true, force: true });
});

const deps = (maxBytes = 1024 * 1024) => ({
  ...{ git: source.git, reposDir, maxBytes },
  clone: { allowedHosts: [], network: internet },
});
const uploaded = { source: 'bundle', bytes: 1_024 } as const;
const prepare = (maxBytes?: number) =>
  prepareImport(
    deps(maxBytes),
    target,
    uploaded,
    (phase) => {
      phases.push(phase);
      return Promise.resolve();
    },
    signal(),
  );
/** Runs git in the imported repository. */
const inProject = async (...args: readonly string[]) =>
  (
    await source.git.run(
      [`--git-dir=${repositoryPath(reposDir, target.orgId, target.projectId)}`, ...args],
      { signal: signal() },
    )
  ).trim();
async function importedCommit(): Promise<CommitId> {
  const prepared = await prepare();
  if (!prepared.ok) {
    throw new Error(prepared.error.message);
  }
  await placeImport({ reposDir }, target);
  return prepared.value;
}
async function hasPath(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

describe('importing a bundle', { timeout: 30_000 }, () => {
  it('keeps the default branch’s whole history as main, and nothing of other branches', async () => {
    const second = await source.commitTo('refs/heads/main', { 'a.md': 'One.' }, source.first);
    const third = await source.commitTo('refs/heads/main', { 'b.md': 'Two.' }, second);
    const other = await source.commitTo('refs/heads/other', { 'secret.md': 'Not this.' }, second);
    await source.commitTo('refs/heads/crewboard/a/b', { 'c.md': 'Nor this.' }, second);
    await source.run('tag', 'v1', third);
    await source.upload(reposDir, target, '--all');

    expect(await importedCommit()).toBe(third);
    expect(await inProject('rev-list', 'HEAD')).toBe([third, second, source.first].join('\n'));
    expect(await inProject('for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    expect(await inProject('symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    // Not even as an object no ref reaches, which a runner's bundle could never show anyone.
    await expect(inProject('cat-file', '-e', other)).rejects.toThrow('cat-file failed');
    await inProject('fsck', '--strict');
    expect(phases).toEqual(['unpacking', 'checking', 'finishing']);
  });

  it('takes the only branch as main when the bundle has no HEAD', async () => {
    const tip = await source.commitTo('refs/heads/trunk', { 'a.md': 'One.' }, source.first);
    await source.upload(reposDir, target, 'refs/heads/trunk');
    expect(await importedCommit()).toBe(tip);
    expect(await inProject('rev-parse', 'refs/heads/main')).toBe(tip);
  });

  it('keeps submodules and Git LFS files as they are, without fetching anything', async () => {
    const pointer = await source.writeObject(
      'blob',
      Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:example\nsize 12\n'),
    );
    const modules = await source.writeObject(
      'blob',
      Buffer.from('[submodule "vendor"]\n\tpath = vendor\n\turl = https://example.invalid/x\n'),
    );
    const tree = await source.writeObject(
      'tree',
      treeBody([
        { mode: '100644', name: '.gitmodules', id: modules },
        { mode: '100644', name: 'large.bin', id: pointer },
        { mode: '160000', name: 'vendor', id: 'c0ffee'.padEnd(40, '0') },
      ]),
    );
    const commit = await source.run('commit-tree', tree, '-m', 'Example work');
    await source.run('update-ref', 'refs/heads/main', commit);
    await source.upload(reposDir, target, 'HEAD', 'main');

    expect(await importedCommit()).toBe(commit);
    expect(await inProject('rev-parse', 'main^{tree}')).toBe(tree);
  });

  it('accepts a file mode an old tool padded with a zero', async () => {
    const file = await source.writeObject('blob', Buffer.from('x'));
    const folder = await source.writeObject(
      'tree',
      treeBody([{ mode: '100644', name: 'a', id: file }]),
    );
    const tree = await source.writeObject(
      'tree',
      treeBody([{ mode: '040000', name: 'docs', id: folder }]),
    );
    const commit = await source.run('commit-tree', tree, '-m', 'Example work');
    await source.run('update-ref', 'refs/heads/main', commit);
    await source.upload(reposDir, target, 'HEAD', 'main');
    expect(await importedCommit()).toBe(commit);
  });
});

describe('refusing a bundle', { timeout: 30_000 }, () => {
  const refusal = (reason: string) => ({ ok: false, error: { code: 'ImportRefused', reason } });

  it.each(['.git', '..', '.GIT', 'git~1'])('refuses a tree with a file named %s', async (name) => {
    const file = await source.writeObject('blob', Buffer.from('x'));
    const tree = await source.writeObject('tree', treeBody([{ mode: '100644', name, id: file }]));
    const commit = await source.run('commit-tree', tree, '-m', 'Example attack');
    await source.run('update-ref', 'refs/heads/main', commit);
    await source.upload(reposDir, target, 'HEAD', 'main');
    expect(await prepare()).toMatchObject(refusal('damaged'));
  });

  it('refuses a symlink in place of .gitmodules', async () => {
    const link = await source.writeObject('blob', Buffer.from('../elsewhere'));
    const tree = await source.writeObject(
      'tree',
      treeBody([{ mode: '120000', name: '.gitmodules', id: link }]),
    );
    const commit = await source.run('commit-tree', tree, '-m', 'Example attack');
    await source.run('update-ref', 'refs/heads/main', commit);
    await source.upload(reposDir, target, 'HEAD', 'main');
    expect(await prepare()).toMatchObject(refusal('damaged'));
  });

  it.each([
    // Ten million files of one byte, 10 MB in all.
    { levels: 7, width: 10, leaves: 'files' },
    // A billion folders and not one file.
    { levels: 9, width: 10, leaves: 'nothing' },
  ] as const)('stops counting a tiny bundle of $leaves, $levels levels deep', async (shape) => {
    await aTreeBomb(source, shape);
    await source.upload(reposDir, target, 'HEAD', 'main');
    const { size } = await stat(importUploadPath(reposDir, target.orgId, target.importId));
    expect(size).toBeLessThan(2_000);

    expect(await prepare()).toMatchObject(refusal('too_many_files'));
    expect(phases).toEqual(['unpacking', 'checking']);
  });

  it('stops git before a tiny bundle’s file fills the worker’s memory', async () => {
    const upload = importUploadPath(reposDir, target.orgId, target.importId);
    await mkdir(dirname(upload), { recursive: true });
    const save = async (copies: number) => {
      const bundle = aDeltaBomb(copies);
      expect(bundle.length).toBeLessThan(20_000);
      await writeFile(upload, bundle);
    };
    // About 700 MiB: over what git may ask for at once, and under the limit on a branch's files.
    await save(44);
    expect(await prepare()).toMatchObject(refusal('damaged'));
    expect(phases).toEqual(['unpacking']);
    // The same bundle with a smaller file is a good one, so its size alone was refused.
    await save(2);
    expect(await prepare()).toMatchObject({ ok: true });
  });

  it('refuses a repository larger on disk than the limit', async () => {
    await source.commitTo('refs/heads/main', { 'a.md': 'One.' }, source.first);
    await source.upload(reposDir, target, 'HEAD', 'main');
    expect(await prepare(100)).toMatchObject(refusal('too_large'));
  });

  it('refuses the bundle of a shallow clone, and says so', async () => {
    const second = await source.commitTo('refs/heads/main', { 'a.md': 'One.' }, source.first);
    await source.commitTo('refs/heads/main', { 'a.md': 'Two.' }, second);
    const shallow = join(reposDir, 'shallow.git');
    const url = `file://${source.gitDir.replaceAll('\\', '/').replace(/^(?!\/)/, '/')}`;
    await source.git.run(['clone', '--bare', '--quiet', '--depth=1', url, shallow], {
      signal: signal(),
    });
    const upload = importUploadPath(reposDir, target.orgId, target.importId);
    await mkdir(dirname(upload), { recursive: true });
    const bundle = ['bundle', 'create', '--quiet', upload, 'HEAD', 'main'];
    await source.git.run([`--git-dir=${shallow}`, ...bundle], { signal: signal() });
    expect(await prepare()).toMatchObject(refusal('shallow_history'));
  });

  it('refuses a bundle that needs commits it does not hold', async () => {
    await source.commitTo('refs/heads/main', { 'a.md': 'One.' }, source.first);
    await source.upload(reposDir, target, 'main', `^${source.first}`);
    expect(await prepare()).toMatchObject(refusal('incomplete_history'));
  });

  it('refuses a bundle of SHA-256 objects', async () => {
    const other = join(reposDir, 'sha256.git');
    const at = `--git-dir=${other}`;
    const run = async (...args: readonly string[]) =>
      (await source.git.run(args, { signal: signal() })).trim();
    await run('init', '--bare', '--quiet', '--object-format=sha256', other);
    const commit = await run(at, 'commit-tree', await run(at, 'write-tree'), '-m', 'Example');
    await run(at, 'update-ref', 'refs/heads/main', commit);
    const upload = importUploadPath(reposDir, target.orgId, target.importId);
    await mkdir(dirname(upload), { recursive: true });
    await run(at, 'bundle', 'create', '--quiet', upload, 'refs/heads/main');
    expect(await prepare()).toMatchObject(refusal('unsupported_object_format'));
  });

  it('refuses a bundle whose pack is cut off, and a file that is no bundle', async () => {
    const upload = importUploadPath(reposDir, target.orgId, target.importId);
    await mkdir(dirname(upload), { recursive: true });
    await writeFile(upload, `# v2 git bundle\n${source.first} HEAD\n\nPACK`);
    expect(await prepare()).toMatchObject(refusal('damaged'));
    await writeFile(upload, 'PK\u0003\u0004 an archive');
    expect(await prepare()).toMatchObject(refusal('not_a_bundle'));
  });

  it('leaves no repository, and nothing at all once its files are discarded', async () => {
    await source.upload(reposDir, target, 'HEAD', 'main');
    expect(await prepare(1)).toMatchObject(refusal('too_large'));
    expect(await hasPath(repositoryPath(reposDir, target.orgId, target.projectId))).toBe(false);
    await discardImportFiles({ reposDir }, target);
    expect(await readdir(join(reposDir, '.tmp'))).toEqual([]);
    expect(await readdir(join(reposDir, '.uploads', target.orgId))).toEqual([]);
  });
});

describe('repeating a step', { timeout: 30_000 }, () => {
  it('prepares and places again after a try that was cut short', async () => {
    const tip = await source.commitTo('refs/heads/main', { 'a.md': 'One.' }, source.first);
    await source.upload(reposDir, target, 'HEAD', 'main');
    await prepare();
    expect(await importedCommit()).toBe(tip);
    // Its record failed after the rename: the next try finds it in place.
    await placeImport({ reposDir }, target);
    expect(await inProject('rev-parse', 'main')).toBe(tip);
  });

  it('replaces the repository a stopped attempt put in place but never recorded', async () => {
    await source.upload(reposDir, target, 'HEAD', 'main');
    await importedCommit();
    const tip = await source.commitTo('refs/heads/main', { 'a.md': 'One.' }, source.first);
    target = { ...target, importId: ImportId.generate(ids) };
    await source.upload(reposDir, target, 'HEAD', 'main');
    await importedCommit();
    expect(await inProject('rev-parse', 'main')).toBe(tip);
  });

  it('says so when its files are gone', async () => {
    await expect(prepare()).rejects.toThrow(ImportFilesMissing);
    await expect(placeImport({ reposDir }, target)).rejects.toThrow(ImportFilesMissing);
  });

  it('stops when the attempt is no longer the current one', async () => {
    await source.upload(reposDir, target, 'HEAD', 'main');
    const stop = () => Promise.reject(new Error('Example: another attempt replaced it.'));
    await expect(prepareImport(deps(), target, uploaded, stop, signal())).rejects.toThrow(
      'replaced it',
    );
  });
});
