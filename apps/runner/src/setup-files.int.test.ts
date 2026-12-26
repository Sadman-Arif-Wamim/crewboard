// What a setup command makes stays out of the run's change, against real git in a real worktree.
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseCommitId } from '@crewboard/domain';
import { createGit } from '@crewboard/git';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyFolder } from './nested-git.ts';
import { commitWork, stageAtBase, type RunCheckout } from './run-work.ts';
import { putFilesBack, settleSetup } from './setup-files.ts';

const git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
const isWindows = process.platform === 'win32';
let root: string;
let checkout: RunCheckout;

async function write(path: string, text = 'example\n'): Promise<void> {
  const file = join(checkout.path, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}
const remove = (path: string) => rm(join(checkout.path, path), { recursive: true });

/** A worktree on the run's branch, at a commit with `files`. */
async function aCheckout(files: Readonly<Record<string, string>>): Promise<RunCheckout> {
  const folder = await mkdtemp(join(root, 'project-'));
  const [source, path] = [join(folder, 'source'), join(folder, 'workspace')];
  const branch = 'crewboard/example-ticket/example-run';
  const inSource = (...args: string[]) => git.run(['-C', source, ...args], { signal });
  await git.run(['init', '--quiet', '--initial-branch=main', source], { signal });
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(source, name)), { recursive: true });
    await writeFile(join(source, name), text);
  }
  await inSource('add', '--all');
  await inSource('commit', '--quiet', '-m', 'base');
  await inSource('worktree', 'add', '--quiet', '-B', branch, path);
  const baseCommit = parseCommitId((await inSource('rev-parse', 'HEAD')).trim());
  if (!baseCommit.ok) {
    throw new Error('Expected a commit ID.');
  }
  const gitDir = (await git.run(['rev-parse', '--absolute-git-dir'], { signal, cwd: path })).trim();
  return { path, gitDir, branch, baseCommit: baseCommit.value, pipelineCommit: baseCommit.value };
}

/** Each file the run's commit adds, changes or deletes, with a letter for which. */
async function committed(setupMade: ReadonlySet<string>): Promise<readonly string[]> {
  const work = await commitWork(git, checkout, 'Example run', signal, setupMade);
  if (work.kind !== 'committed') {
    return [work.kind];
  }
  const printed = await git.run(
    [...['diff', '--name-status', '--no-renames', '-z'], ...[checkout.baseCommit, work.commit]],
    { signal, env: { GIT_DIR: checkout.gitDir } },
  );
  const parts = printed.split('\0');
  return parts.flatMap((part, at) => (at % 2 === 1 ? [`${parts[at - 1] ?? ''} ${part}`] : []));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-setup-files-int-'));
  checkout = await aCheckout({
    'package.json': '{}\n',
    'src/index.js': 'one\n',
    'src/old.js': 'old\n',
    'packages/a/package.json': '{}\n',
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

describe('the change of a run whose setup made files', () => {
  it('holds the agent’s work alone, though nothing ignores what setup made', async () => {
    await write('node_modules/example/index.js');
    await write('packages/a/node_modules/example/index.js');
    await write('src/generated.js');
    // A tracked file that setup rewrote is put back, and is not in the change either.
    await write('package.json', '{ "example": true }\n');
    const setupMade = await settleSetup(git, checkout, signal);
    expect([...setupMade].toSorted()).toEqual([
      'node_modules',
      'packages/a/node_modules',
      'src/generated.js',
    ]);
    expect(await readFile(join(checkout.path, 'package.json'), 'utf8')).toBe('{}\n');

    // As a test run does, into a folder that setup made.
    await write('node_modules/.vite/results.json');
    await write('src/generated.js', 'changed\n');
    expect(await committed(setupMade)).toEqual(['empty']);

    await write('src/index.js', 'two\n');
    await write('src/new folder/née.js');
    await write('node_modules-notes.txt');
    await remove('src/old.js');
    expect(await committed(setupMade)).toEqual([
      'A node_modules-notes.txt',
      'M src/index.js',
      'A src/new folder/née.js',
      'D src/old.js',
    ]);
  });

  it('holds a file that became a folder, and a folder that became a file', async () => {
    await write('node_modules/example/index.js');
    const setupMade = await settleSetup(git, checkout, signal);
    await remove('package.json');
    await write('package.json/inside.txt');
    await remove('src');
    await write('src');
    expect((await committed(setupMade)).toSorted()).toEqual([
      ...['A package.json/inside.txt', 'A src'],
      ...['D package.json', 'D src/index.js', 'D src/old.js'],
    ]);
  });

  it.skipIf(isWindows)('holds a folder that became a link to another', async () => {
    await write('node_modules/example/index.js');
    const setupMade = await settleSetup(git, checkout, signal);
    await remove('src');
    // The same name is behind the link, with the same text, so it seems to be there still.
    await write('packages/a/old.js', 'old\n');
    await symlink('packages/a', join(checkout.path, 'src'));
    expect((await committed(setupMade)).toSorted()).toEqual([
      ...['A packages/a/old.js', 'A src'],
      ...['D src/index.js', 'D src/old.js'],
    ]);
  });

  it.skipIf(isWindows)('takes every name as it is, never as a pattern or as text', async () => {
    await write('node_modules/example/index.js');
    const setupMade = await settleSetup(git, checkout, signal);
    const names = ['*', ':(exclude)new.js', ':/', 'line\nbreak.js', 'new.js'];
    for (const name of names.filter((one) => one !== ':/')) {
      await write(name);
    }
    // Not UTF-8, so it cannot be a string.
    const bytes = Buffer.concat([Buffer.from(`${checkout.path}/latin-`), Buffer.from([0xe9])]);
    await writeFile(bytes, 'example\n');
    const work = await committed(setupMade);
    expect(work).toHaveLength(5);
    for (const name of ['*', ':(exclude)new.js', 'line\nbreak.js', 'new.js']) {
      expect(work).toContain(`A ${name}`);
    }
  });

  it('puts back a tracked file that setup replaced with a folder', async () => {
    await remove('src/index.js');
    await write('src/index.js/inside.txt');
    expect(await settleSetup(git, checkout, signal)).toEqual(new Set());
    expect(await readFile(join(checkout.path, 'src', 'index.js'), 'utf8')).toBe('one\n');
  });
});

it('brings every tracked file of the run’s commit back to an emptied workspace', async () => {
  await write('src/index.js', 'two\n');
  await write('.gitignore', 'secret.txt\n');
  await write('secret.txt');
  expect(await committed(new Set())).toEqual(['A .gitignore', 'M src/index.js']);

  await emptyFolder(checkout.path);
  await putFilesBack(git, checkout, signal);

  expect((await readdir(checkout.path)).toSorted()).toEqual(
    ['.gitignore', 'package.json', 'packages', 'src'].toSorted(),
  );
  expect(await readFile(join(checkout.path, 'src', 'index.js'), 'utf8')).toBe('two\n');
  // The workspace has no .git now, and the runner's own git needs none.
  await write('src/later.js');
  expect(await committed(new Set())).toContain('A src/later.js');
});

describe('the setup of a project without a pipeline file', () => {
  const setupOf = async (files: Readonly<Record<string, string>>) => {
    checkout = await aCheckout(files);
    const found = await stageAtBase(git, checkout, 'build', signal);
    return found.ok ? found.stage.setupCommand : found.message;
  };
  const retry = {
    ...{ max_attempts: 1, initial_interval_seconds: 1 },
    ...{ backoff_coefficient: 1, max_interval_seconds: 1 },
  };
  const pipelineWith = (more: object) =>
    JSON.stringify({
      version: 1,
      stages: [
        { name: 'build', kind: 'agent', timeout_minutes: 5, retry, ...more },
        { name: 'review', kind: 'human', timeout_minutes: 60 },
        { name: 'merge', kind: 'merge', timeout_minutes: 5, retry },
      ],
    });

  it('is npm’s own with npm’s lockfile at the top level, and none otherwise', async () => {
    const lockfile = { 'package-lock.json': '{}\n' };
    expect(await setupOf(lockfile)).toEqual(['npm', 'ci']);
    expect(await setupOf({ 'package.json': '{}\n' })).toBeUndefined();
    expect(await setupOf({ 'sub/package-lock.json': '{}\n' })).toBeUndefined();
  });

  it('is only what the pipeline file says, once there is one', async () => {
    const lockfile = { 'package-lock.json': '{}\n' };
    const path = '.crewboard/pipeline.json';
    expect(await setupOf({ ...lockfile, [path]: pipelineWith({}) })).toBeUndefined();
    const setup_command = ['node', 'setup.js'];
    expect(await setupOf({ [path]: pipelineWith({ setup_command }) })).toEqual(setup_command);
  });
});
