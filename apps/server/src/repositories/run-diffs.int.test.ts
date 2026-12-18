// The review diff against real git and a real repository: what changed, kept byte for byte
// however hostile the work's text, and the limits on what git may print and how long it may run.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { createGit, repositoryPath, type Git } from '@crewboard/git';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGitSlots } from './git-slots.ts';
import { createRunDiffer, type DiffLimits, type DiffRequest } from './run-diffs.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(36),
);
const git: Git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
const limits: DiffLimits = { maxBytes: 64 * 1024, timeoutMs: 30_000 };

function commitId(value: string): CommitId {
  const parsed = parseCommitId(value.trim());
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

let root: string;
let reposDir: string;
let gitDir: string;
let orgId: OrgId;
let projectId: ProjectId;

/** Commits exactly `files` as the whole tree, on top of `parent` if given. */
async function commitFiles(
  files: Readonly<Record<string, string | Buffer>>,
  parent?: CommitId,
): Promise<CommitId> {
  const workTree = await mkdtemp(join(root, 'tree-'));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(workTree, path)), { recursive: true });
    await writeFile(join(workTree, path), content);
  }
  const env = { GIT_INDEX_FILE: join(workTree, '..', `${String(Math.random())}.index`) };
  await git.run([`--git-dir=${gitDir}`, `--work-tree=${workTree}`, 'add', '-A'], { env, signal });
  const tree = await git.run([`--git-dir=${gitDir}`, 'write-tree'], { env, signal });
  const parents = parent === undefined ? [] : ['-p', parent];
  return commitId(
    await git.run([`--git-dir=${gitDir}`, 'commit-tree', tree.trim(), ...parents, '-m', 'work'], {
      signal,
    }),
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-diff-test-'));
  reposDir = join(root, 'repos');
  orgId = OrgId.generate(ids);
  projectId = ProjectId.generate(ids);
  gitDir = repositoryPath(reposDir, orgId, projectId);
  await mkdir(gitDir, { recursive: true });
  await git.run(['init', '--bare', '--quiet', gitDir], { signal });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const differ = (overrides: Partial<Parameters<typeof createRunDiffer>[0]> = {}) =>
  createRunDiffer({ git, reposDir, limits, slots: createGitSlots(1), ...overrides });

const requestFor = (baseCommit: CommitId, commit: CommitId): DiffRequest => ({
  ...{ orgId, projectId },
  ...{ baseCommit, commit },
});

describe('the review diff', () => {
  it('lists each change, with renames, binary files and hostile text kept as they are', async () => {
    const hostile = '<img src=x onerror=alert(1)> \u202Eevil\u202C \u200B\r\n';
    const base = await commitFiles({
      'README.md': 'Hello\n',
      'docs/old name.md': 'A long enough document to be found renamed.\n'.repeat(5),
    });
    const work = await commitFiles(
      {
        'README.md': `Hello\n${hostile}`,
        'docs/new & ünïcode name.md': 'A long enough document to be found renamed.\n'.repeat(5),
        'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0]),
      },
      base,
    );

    const diff = await differ().diff(requestFor(base, work), signal);

    expect(diff.kind).toBe('diff');
    const files = diff.kind === 'diff' ? diff.files : [];
    expect(
      files.map(({ path, previousPath, added, removed }) => ({
        path,
        previousPath,
        added,
        removed,
      })),
    ).toEqual([
      { path: 'README.md', previousPath: null, added: 1, removed: 0 },
      {
        path: 'docs/new & ünïcode name.md',
        previousPath: 'docs/old name.md',
        added: 0,
        removed: 0,
      },
      { path: 'logo.png', previousPath: null, added: null, removed: null },
    ]);
    expect(files[0]?.patch).toContain(`+${hostile}`);
    expect(files[1]?.patch).toContain('rename from');
    expect(files[2]?.patch).toContain('Binary files');
  });

  it('answers a patch over the cap with its files’ statistics only', async () => {
    const base = await commitFiles({ 'a.txt': 'a\n' });
    const work = await commitFiles({ 'a.txt': 'line\n'.repeat(5_000) }, base);

    const diff = await differ({ limits: { ...limits, maxBytes: 16 * 1024 } }).diff(
      requestFor(base, work),
      signal,
    );

    expect(diff).toEqual({
      kind: 'too-large',
      files: [{ path: 'a.txt', previousPath: null, added: 5_000, removed: 1 }],
    });
  });

  it('refuses commits the repository does not hold', async () => {
    const base = await commitFiles({ 'a.txt': 'a\n' });
    const absent = commitId('0123456789abcdef0123456789abcdef01234567');

    expect(await differ().diff(requestFor(base, absent), signal)).toEqual({
      kind: 'commit-unavailable',
    });
  });

  it('stops git at the timeout, and frees its slot on every path', async () => {
    const base = await commitFiles({ 'a.txt': 'a\n' });
    const work = await commitFiles({ 'a.txt': 'b\n' }, base);
    const slots = createGitSlots(1);

    const timedOut = await differ({ slots, timeoutSignal: () => AbortSignal.abort() }).diff(
      requestFor(base, work),
      signal,
    );
    expect(timedOut).toEqual({ kind: 'timed-out' });
    expect((await differ({ slots }).diff(requestFor(base, work), signal)).kind).toBe('diff');
  });

  it('is refused while every git slot is taken', async () => {
    const base = await commitFiles({ 'a.txt': 'a\n' });
    const slots = createGitSlots(1);
    const release = slots.tryAcquire();

    expect(await differ({ slots }).diff(requestFor(base, base), signal)).toEqual({ kind: 'busy' });
    release?.();
  });
});
