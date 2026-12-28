// Real git on temporary repositories: no database or Temporal, so this runs anywhere git does.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { createGit, repositoryPath } from '@crewboard/git';
import { OrgId, ProjectId } from '@crewboard/kernel';
import { systemIdGenerator } from '@crewboard/kernel/system';
import { defaultPipelineFile } from '@crewboard/pipeline-spec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSummary } from './read-summary.ts';

const git = createGit({ timeoutMs: 20_000, host: process.env });
const signal = () => AbortSignal.timeout(20_000);

let root: string;
let gitDir: string;
let request: { readonly orgId: OrgId; readonly projectId: ProjectId };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-read-summary-'));
  request = {
    orgId: OrgId.generate(systemIdGenerator),
    projectId: ProjectId.generate(systemIdGenerator),
  };
  gitDir = repositoryPath(join(root, 'repos'), request.orgId, request.projectId);
  await mkdir(dirname(gitDir), { recursive: true });
  await git.run(['init', '--bare', '--quiet', '--initial-branch=main', gitDir], {
    signal: signal(),
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

type Entry = string | Buffer | { readonly mode: '120000' | '160000'; readonly text: string };

const inRepository = async (...args: string[]) =>
  (await git.run([`--git-dir=${gitDir}`, ...args], { signal: signal() })).trim();

/**
 * Commits these files, by their paths. They go straight into git's index, so that any file system
 * can hold them, links and submodules included.
 */
async function commitOf(files: Readonly<Record<string, Entry>>): Promise<CommitId> {
  for (const [path, entry] of Object.entries(files)) {
    const isPlain = typeof entry === 'string' || Buffer.isBuffer(entry);
    const mode = isPlain ? '100644' : entry.mode;
    const scratch = join(root, 'blob');
    await writeFile(scratch, isPlain ? entry : entry.text);
    const object =
      mode === '160000' ? '1'.repeat(40) : await inRepository('hash-object', '-w', scratch);
    await inRepository('update-index', '--add', '--cacheinfo', `${mode},${object},${path}`);
  }
  return commitOfTree(await inRepository('write-tree'));
}

async function commitOfTree(tree: string): Promise<CommitId> {
  const commit = parseCommitId(await inRepository('commit-tree', tree, '-m', 'Example'));
  if (!commit.ok) {
    throw new Error(commit.error.message);
  }
  return commit.value;
}

const summaryOf = async (files: Readonly<Record<string, Entry>>) =>
  readSummary(
    { git, reposDir: join(root, 'repos') },
    request,
    await commitOf(files),
    AbortSignal.timeout(20_000),
  );

const testScript = JSON.stringify({ scripts: { test: 'example-marker' } });

describe('readSummary', { timeout: 20_000 }, () => {
  it('tells a project’s folders, languages, test command, pipeline and README', async () => {
    const summary = await summaryOf({
      'README.md': '# Example\n',
      'package.json': testScript,
      'pnpm-lock.yaml': 'lockfileVersion: 9',
      'src/index.ts': 'x'.repeat(300),
      'src/web/site.css': 'x'.repeat(100),
    });

    expect(summary).toEqual({
      tree: {
        ...{ files: 5, hidden: 0, unnamed: 0, isPartial: false },
        folders: [
          { path: 'src', files: 2, hidden: 0 },
          { path: 'src/web', files: 1, hidden: 0 },
        ],
      },
      languages: [
        { name: 'TypeScript', percent: 75 },
        { name: 'CSS', percent: 25 },
      ],
      test: { tool: 'pnpm', file: 'package.json' },
      install: 'pnpm',
      pipeline: { source: 'default', testCommands: [['npm', 'test']], isCut: false },
      readme: { kind: 'shown', file: 'README.md', text: '# Example', isCut: false },
    });
    expect(JSON.stringify(summary)).not.toContain('example-marker');
  });

  it('reads the project’s own pipeline file, and says when it breaks the rules', async () => {
    const pipeline = JSON.stringify(defaultPipelineFile).replaceAll('"npm"', '"pnpm"');
    const file = '.crewboard/pipeline.json';
    expect((await summaryOf({ [file]: pipeline })).pipeline).toEqual({
      ...{ source: 'file', testCommands: [['pnpm', 'test']], isCut: false },
    });
    expect((await summaryOf({ [file]: '{}' })).pipeline).toEqual({ source: 'invalid' });
  });

  it('follows no link and enters no submodule', async () => {
    const link = (text: string) => ({ mode: '120000', text }) as const;
    const module = { mode: '160000', text: '' } as const;
    const { readme, test, tree, languages } = await summaryOf({
      'README.md': link('../../outside'),
      'package.json': link('/etc/passwd'),
      'src/link.ts': link('index.js'),
      'libs/module': module,
    });
    expect(readme).toEqual({ kind: 'omitted', file: 'README.md', reason: 'link' });
    expect([test, languages]).toEqual([null, []]);
    expect(tree.files).toBe(4);
    expect((await summaryOf({ 'README.md': module })).readme).toBeNull();
  });

  it('tells .NET by the ending of a file, and does not repeat its name', async () => {
    const link = { mode: '120000', text: 'elsewhere' } as const;
    const dotnet = await summaryOf({
      'A.csproj': link,
      'Example-marker.csproj': '',
      'Z.csproj': link,
    });
    expect(dotnet.test).toEqual({ tool: 'dotnet', file: '*.csproj' });
    expect(JSON.stringify(dotnet)).not.toContain('marker');
  });

  it('tells PHP by Composer’s script, and else by PHPUnit’s settings', async () => {
    expect((await summaryOf({ 'phpunit.xml.dist': '' })).test?.tool).toBe('phpunit');
    const php = await summaryOf({ 'composer.json': testScript });
    expect(php.test).toEqual({ tool: 'composer', file: 'composer.json' });
    expect(JSON.stringify(php)).not.toContain('example-marker');
  });

  it('finds no .NET in a link', async () => {
    const link = { mode: '120000', text: 'elsewhere' } as const;
    expect((await summaryOf({ 'Example.sln': link })).test).toBeNull();
  });

  it('shows no README that is large, or no text', async () => {
    const reasonOf = async (text: string | Buffer) => (await summaryOf({ README: text })).readme;
    expect(await reasonOf('x'.repeat(1024 * 1024 + 1))).toMatchObject({ reason: 'too_large' });
    expect(await reasonOf(Buffer.from([0x23, 0xff, 0xfe]))).toMatchObject({ reason: 'not_text' });
    expect((await summaryOf({ README: 'x'.repeat(1024 * 1024) })).readme).toMatchObject({
      ...{ kind: 'shown', isCut: true },
    });
  });

  it('reads no large package.json, and only files at the top', async () => {
    const large = JSON.stringify({ scripts: { test: 'x' }, filler: 'x'.repeat(256 * 1024) });
    expect(
      await summaryOf({
        'package.json': large,
        'web/package.json': testScript,
        'web/README.md': 'x',
      }),
    ).toMatchObject({ test: null, readme: null });
  });

  it('summarizes a commit without files', async () => {
    expect(await summaryOf({})).toMatchObject({
      tree: { files: 0, folders: [] },
      ...{ languages: [], test: null, install: null, readme: null },
    });
  });

  it('gives the process’s other work a turn while a long listing is read', async () => {
    // The same folder again and again, so that a few objects list many files.
    const treeOf = async (entries: readonly string[]) =>
      (
        await git.run([`--git-dir=${gitDir}`, 'mktree', '--missing'], {
          input: Buffer.from(entries.map((entry) => `${entry}\n`).join('')),
          signal: signal(),
        })
      ).trim();
    const numbers = Array.from({ length: 40 }, (_, at) => String(at));
    let tree = await treeOf(
      numbers.map((at) => `160000 commit ${'1'.repeat(40)}\t${'n'.repeat(200)}${at}`),
    );
    for (let level = 0; level < 2; level += 1) {
      const below = tree;
      tree = await treeOf(numbers.map((at) => `040000 tree ${below}\tc${at}`));
    }
    const large = await commitOfTree(tree);
    let turns = 0;
    let isDone = false;
    const takeTurns = () => {
      turns += 1;
      if (!isDone) {
        setImmediate(takeTurns);
      }
    };
    setImmediate(takeTurns);
    const summary = await readSummary(
      { git, reposDir: join(root, 'repos') },
      request,
      large,
      signal(),
    );
    isDone = true;
    expect(summary.tree.files).toBe(40 ** 3);
    // About 17 MB of listing, which arrives in chunks of at most 64 KiB.
    expect(turns).toBeGreaterThan(100);
  });
});
