// A run's work against real git: committed as crewboard through the worktree's own git folder,
// measured against the base commit, bundled with only the run's branch, and tested with the
// command the pipeline at the base commit names.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { createGit, gitIdentity, type Git } from '@crewboard/git';
import type { AgentStage } from '@crewboard/pipeline-spec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeNestedGit } from './nested-git.ts';
import { allowlistedEnvironment } from './programs.ts';
import {
  bundleBranch,
  changedFiles,
  commitWork,
  diffStatsOf,
  runTests,
  stageAtBase,
  type RunCheckout,
} from './run-work.ts';

const git: Git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
const branch = 'crewboard/example-ticket/example-run';

let root: string;
let checkout: RunCheckout;

function commitId(text: string): CommitId {
  const parsed = parseCommitId(text.trim());
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

/** A cache repository whose main holds `files`, and a worktree of it on the run's branch. */
async function aCheckout(files: Readonly<Record<string, string>>): Promise<RunCheckout> {
  const source = join(root, 'source');
  await git.run(['init', '--quiet', '--initial-branch=main', source], { signal });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(source, path, '..'), { recursive: true });
    await writeFile(join(source, path), content);
  }
  await git.run(['-C', source, 'add', '--all'], { signal });
  await git.run(['-C', source, 'commit', '--quiet', '-m', 'base'], { signal });
  const baseCommit = commitId(await git.run(['-C', source, 'rev-parse', 'HEAD'], { signal }));
  const cache = join(root, 'cache.git');
  await git.run(['clone', '--quiet', '--bare', source, cache], { signal });
  const path = join(root, 'workspace');
  await git.run(
    [`--git-dir=${cache}`, 'worktree', 'add', '--quiet', '-B', branch, path, baseCommit],
    { signal },
  );
  const gitDir = (await git.run(['rev-parse', '--absolute-git-dir'], { signal, cwd: path })).trim();
  return { path, gitDir, branch, baseCommit, pipelineCommit: baseCommit };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-run-work-int-'));
  checkout = await aCheckout({ 'README.md': 'Example\n', 'bin/data': 'binary\u0000data' });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('commitWork', () => {
  it('answers empty when the agent changed nothing', async () => {
    expect(await commitWork(git, checkout, 'Example run', signal)).toEqual({ kind: 'empty' });
  });

  it('commits the workspace as crewboard on the run’s branch, with its diff statistics', async () => {
    await mkdir(join(checkout.path, 'src'));
    await writeFile(join(checkout.path, 'src', 'greeting.js'), 'one\ntwo\nthree\n');
    await writeFile(join(checkout.path, 'README.md'), 'Changed\n');

    const work = await commitWork(git, checkout, 'Example run', signal);

    expect(work).toMatchObject({
      kind: 'committed',
      diff: { filesChanged: 2, insertions: 4, deletions: 1 },
    });
    const env = { GIT_DIR: checkout.gitDir };
    const identity = `${gitIdentity.name} <${gitIdentity.email}>`;
    const commit = work.kind === 'committed' ? work.commit : undefined;
    expect((await git.run(['rev-parse', `refs/heads/${branch}`], { signal, env })).trim()).toBe(
      commit,
    );
    expect(
      (
        await git.run(['log', '-1', '--format=%an <%ae>|%cn <%ce>|%P', branch], { signal, env })
      ).trim(),
    ).toBe(`${identity}|${identity}|${checkout.baseCommit}`);
  });

  it('commits through the worktree’s own git folder, whatever the agent wrote in .git', async () => {
    const elsewhere = join(root, 'elsewhere.git');
    await git.run(['init', '--quiet', '--bare', elsewhere], { signal });
    // Replaced rather than overwritten: Windows refuses to open a hidden file for writing.
    await rm(join(checkout.path, '.git'));
    await writeFile(join(checkout.path, '.git'), `gitdir: ${elsewhere}\n`);
    await writeFile(join(checkout.path, 'new.txt'), 'new\n');

    const work = await commitWork(git, checkout, 'Example run', signal);

    expect(work.kind).toBe('committed');
    const refs = await git.run([`--git-dir=${elsewhere}`, 'for-each-ref'], { signal });
    expect(refs).toBe('');
  });
});

describe('commitWork with submodules', () => {
  /**
   * An attack a later run can make: the base commit holds the gitlink `sub`, from a repository an
   * earlier run left there, and the agent makes that repository again, now with a filter that runs
   * a command of its own.
   */
  async function attack(marker: string): Promise<RunCheckout> {
    const sub = join(checkout.path, 'sub');
    const inSub = (...args: string[]) => git.run(['-C', sub, ...args], { signal });
    await git.run(['init', '--quiet', sub], { signal });
    await writeFile(join(sub, 'tracked.txt'), 'one\n');
    await inSub('add', '--all');
    await inSub('commit', '--quiet', '-m', 'inner');
    const inner = (await inSub('rev-parse', 'HEAD')).trim();

    const env = { GIT_DIR: checkout.gitDir, GIT_WORK_TREE: checkout.path };
    const run = (...args: string[]) => git.run(args, { signal, env, cwd: checkout.path });
    await run('update-index', '--add', '--cacheinfo', `160000,${inner},sub`);
    await run('commit', '--quiet', '-m', 'A submodule');
    const baseCommit = commitId(await run('rev-parse', 'HEAD'));

    const command = `echo ran > '${marker.replaceAll('\\', '/')}'; cat`;
    await inSub('config', 'filter.evil.clean', command);
    await writeFile(join(sub, '.gitattributes'), '* filter=evil\n');
    await writeFile(join(sub, 'tracked.txt'), 'two\n');
    await writeFile(join(checkout.path, 'new.txt'), 'new\n');
    return { ...checkout, baseCommit };
  }

  const ran = (marker: string) =>
    readFile(marker, 'utf8').then(
      () => true,
      () => false,
    );

  it('runs a nested repository’s filter if its .git is still there', async () => {
    // The attack itself: should git stop doing this, the next test would prove nothing.
    const marker = join(root, 'marker');
    await commitWork(git, await attack(marker), 'Example run', signal);
    expect(await ran(marker)).toBe(true);
  }, 60_000);

  it('runs nothing once nested .git entries are removed, and keeps the submodule', async () => {
    const marker = join(root, 'marker');
    const later = await attack(marker);
    expect(await removeNestedGit(checkout.path)).toEqual(['sub/.git']);
    const work = await commitWork(git, later, 'Example run', signal);

    expect(await ran(marker)).toBe(false);
    expect(work).toMatchObject({ kind: 'committed', diff: { filesChanged: 1 } });
  }, 60_000);

  it('refuses a submodule the run adds', async () => {
    const inner = join(checkout.path, 'added');
    await git.run(['init', '--quiet', inner], { signal });
    await writeFile(join(inner, 'a.txt'), 'a\n');
    await git.run(['-C', inner, 'add', '--all'], { signal });
    await git.run(['-C', inner, 'commit', '--quiet', '-m', 'inner'], { signal });
    expect(await commitWork(git, checkout, 'Example run', signal)).toEqual({
      kind: 'submodules',
      paths: ['added'],
    });
  }, 60_000);
});

describe('changedFiles', () => {
  /** The checkout after a run that wrote and removed these files, as the next stage starts from it. */
  async function after(written: readonly string[], removed: readonly string[] = []) {
    for (const name of written) {
      await mkdir(join(checkout.path, name, '..'), { recursive: true });
      await writeFile(join(checkout.path, name), 'new\n');
    }
    for (const name of removed) {
      await rm(join(checkout.path, name));
    }
    const work = await commitWork(git, checkout, 'Example run', signal);
    return { ...checkout, baseCommit: work.kind === 'committed' ? work.commit : baseOf(checkout) };
  }
  const baseOf = ({ baseCommit }: RunCheckout) => baseCommit;

  it('names what the work before this job added or changed, exactly as git has it', async () => {
    const next = await after(['src/größe.js', 'README.md'], ['bin/data']);
    expect(await changedFiles(git, next, signal)).toEqual({
      ...{ names: ['README.md', 'src/größe.js'], total: 2 },
    });
    expect(await changedFiles(git, checkout, signal)).toEqual({ names: [], total: 0 });
  });

  it('stops at the most names and says how many there are', async () => {
    const next = await after(Array.from({ length: 201 }, (_, at) => `few/${String(at)}`));
    const changed = await changedFiles(git, next, signal);
    expect(changed.names).toHaveLength(200);
    expect(changed.total).toBe(201);
  }, 60_000);
});

describe('bundleBranch', () => {
  it('bundles only the run’s branch, needing only the base commit', async () => {
    await writeFile(join(checkout.path, 'new.txt'), 'new\n');
    const work = await commitWork(git, checkout, 'Example run', signal);
    const path = join(root, 'branch.bundle');

    await bundleBranch(git, checkout, path, signal);

    const header = (await readFile(path, 'latin1')).split('\n\n')[0] ?? '';
    const commit = work.kind === 'committed' ? work.commit : '';
    expect(header.split('\n').slice(1)).toEqual([
      `-${checkout.baseCommit} base`,
      `${commit} refs/heads/${branch}`,
    ]);
  });
});

describe('stageAtBase', () => {
  it('uses the default pipeline when the base commit has no pipeline file', async () => {
    const found = await stageAtBase(git, checkout, 'build', signal);
    expect(found).toMatchObject({
      ok: true,
      stage: { kind: 'agent', testCommand: ['npm', 'test'] },
    });
    expect(await stageAtBase(git, checkout, 'review', signal)).toMatchObject({ ok: false });
  });

  it('reads the pipeline file at the base commit, not the agent’s copy', async () => {
    await rm(root, { recursive: true, force: true });
    await mkdir(root);
    const retry = {
      max_attempts: 1,
      initial_interval_seconds: 1,
      backoff_coefficient: 1,
      max_interval_seconds: 1,
    };
    const pipeline = {
      version: 1,
      stages: [
        {
          name: 'code',
          kind: 'agent',
          timeout_minutes: 5,
          retry,
          test_command: ['node', '--test'],
        },
        { name: 'review', kind: 'human', timeout_minutes: 60 },
        { name: 'merge', kind: 'merge', timeout_minutes: 5, retry },
      ],
    };
    checkout = await aCheckout({ '.crewboard/pipeline.json': JSON.stringify(pipeline) });
    await writeFile(join(checkout.path, '.crewboard', 'pipeline.json'), '{ "changed": true }');

    const expected = { ok: true, stage: { timeoutMinutes: 5, testCommand: ['node', '--test'] } };
    expect(await stageAtBase(git, checkout, 'code', signal)).toMatchObject(expected);

    // Nor the copy an earlier run committed, which the next stage's job starts from.
    const work = await commitWork(git, checkout, 'Example run', signal);
    const baseCommit = work.kind === 'committed' ? work.commit : checkout.baseCommit;
    expect(baseCommit).not.toBe(checkout.baseCommit);
    expect(await stageAtBase(git, { ...checkout, baseCommit }, 'code', signal)).toMatchObject(
      expected,
    );
  });
});

describe('runTests', () => {
  const stage = (testCommand: AgentStage['testCommand']): AgentStage => ({
    kind: 'agent',
    name: 'build' as AgentStage['name'],
    timeoutMinutes: 5,
    retry: {
      maxAttempts: 1,
      initialIntervalSeconds: 1,
      backoffCoefficient: 1,
      maxIntervalSeconds: 1,
    },
    setupCommand: undefined,
    testCommand,
  });
  const options = (timeoutMs = 20_000) => ({
    cwd: checkout.path,
    env: allowlistedEnvironment(process.env),
    timeoutMs,
    signal,
    redact: (text: string) => text,
  });

  it('passes, fails or times out by what the command does', async () => {
    expect(await runTests(stage(undefined), options())).toEqual({ status: 'not_configured' });
    expect(
      await runTests(stage([process.execPath, '-e', 'console.log("all good")']), options()),
    ).toMatchObject({ status: 'passed', outputTail: 'all good\n' });
    expect(
      await runTests(
        stage([process.execPath, '-e', 'console.error("broken"); process.exit(2)']),
        options(),
      ),
    ).toMatchObject({ status: 'failed', exitCode: 2, outputTail: 'broken\n' });
    expect(
      await runTests(stage([process.execPath, '-e', 'setInterval(() => {}, 1000)']), options(300)),
    ).toMatchObject({ status: 'timed_out' });
  }, 30_000);

  it('fails a command that cannot start, saying why', async () => {
    const run = await runTests(stage([join(root, 'no-such-test-program')]), options());
    expect(run).toMatchObject({ status: 'failed', exitCode: null });
  });
});

describe('diffStatsOf', () => {
  it('counts a binary file as changed, with no lines', () => {
    expect(diffStatsOf('3\t1\tsrc/a.js\n-\t-\tbin/data\n')).toEqual({
      filesChanged: 2,
      insertions: 3,
      deletions: 1,
    });
  });
});
