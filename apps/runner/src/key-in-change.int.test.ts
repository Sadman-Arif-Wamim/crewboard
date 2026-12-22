// The search for an engine's key in a run's commits, against real git.
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseCommitId, type CommitId } from '@crewboard/domain';
import { createGit } from '@crewboard/git';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addedTexts, findKeyInChange } from './key-in-change.ts';

const git = createGit({ timeoutMs: 30_000, host: process.env });
const signal = new AbortController().signal;
const key = 'example/engine+key "0123456789"';
const keys = [
  { variable: 'SHORT_SETTING', value: 'true' },
  { variable: 'EXAMPLE_KEY', value: key },
];
/** Beside the key wherever a test writes it. Searching for it instead must find it. */
const marker = 'example-harmless-marker';

let folder: string;
let baseCommit: CommitId;

const run = (...args: readonly string[]) => git.run(['-C', folder, ...args], { signal });

async function commit(): Promise<CommitId> {
  await run('add', '--all', '--force');
  await run('commit', '--quiet', '--allow-empty', '-m', 'Example');
  const parsed = parseCommitId((await run('rev-parse', 'HEAD')).trim());
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

async function write(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(join(folder, path)), { recursive: true });
  await writeFile(join(folder, path), content);
}

/** What the search finds in the commits since the base: the engine's keys, and the marker. */
async function search() {
  const checkout = { gitDir: join(folder, '.git'), baseCommit };
  const tip = await commit();
  const look = (wanted: typeof keys) => findKeyInChange(git, checkout, tip, wanted, signal);
  return {
    key: await look(keys),
    marker: await look([{ variable: 'MARKER', value: marker }]),
  };
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-key-int-'));
  await run('init', '--quiet', '--initial-branch=main');
  await run('config', 'core.autocrlf', 'false');
  await write('old.txt', `one\n${key} ${marker}\nthree\n`);
  baseCommit = await commit();
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe('findKeyInChange', () => {
  it.each([
    ['as it is', key],
    ['escaped in JSON', JSON.stringify(key)],
    ['URL-encoded', encodeURIComponent(key)],
    ['in base64', Buffer.from(key).toString('base64')],
    ['inside other base64', Buffer.from(`user:${key}:x`).toString('base64')],
  ])(
    'finds a key %s, naming its file and variable',
    async (_how, form) => {
      await write('src/new file.txt', `first\n++ ${form} ${marker}\n`);
      expect(await search()).toEqual({
        key: { kind: 'found', path: 'src/new file.txt', variable: 'EXAMPLE_KEY' },
        marker: { kind: 'found', path: 'src/new file.txt', variable: 'MARKER' },
      });
    },
    30_000,
  );

  it('finds a key in a binary file, in one marked as binary, and in UTF-16', async () => {
    const found = { kind: 'found', variable: 'EXAMPLE_KEY' };
    await write('.gitattributes', '*.dat -diff\n');
    await write('a.dat', key);
    expect((await search()).key).toMatchObject({ ...found, path: 'a.dat' });
    await rm(join(folder, 'a.dat'));
    baseCommit = await commit();
    await write('b.bin', Buffer.from(`\0\u0001${key}`));
    expect((await search()).key).toMatchObject({ ...found, path: 'b.bin' });
    await rm(join(folder, 'b.bin'));
    baseCommit = await commit();
    await write('c.txt', Buffer.from(key, 'utf16le'));
    expect((await search()).key).toMatchObject({ ...found, path: 'c.txt' });
  }, 30_000);

  it('finds a key in the name of a new file or folder', async () => {
    const encoded = encodeURIComponent(key);
    await write(`${encoded}-${marker}/a.txt`, 'a\n');
    expect(await search()).toEqual({
      key: { kind: 'found', path: `${encoded}-${marker}/a.txt`, variable: 'EXAMPLE_KEY' },
      marker: { kind: 'found', path: `${encoded}-${marker}/a.txt`, variable: 'MARKER' },
    });
  }, 30_000);

  it('finds a key of several lines', async () => {
    const lines = 'example-first-line\nexample-second-line';
    await write('new.txt', `a\n${lines}\nb\n`);
    const tip = await commit();
    const checkout = { gitDir: join(folder, '.git'), baseCommit };
    const wanted = [{ variable: 'LINES', value: lines }];
    expect(await findKeyInChange(git, checkout, tip, wanted, signal)).toMatchObject({
      path: 'new.txt',
    });
  }, 30_000);

  it('finds a key that a later commit of the run took out again', async () => {
    await write('new.txt', key);
    await commit();
    await rm(join(folder, 'new.txt'));
    expect((await search()).key).toMatchObject({ kind: 'found', path: 'new.txt' });
  }, 30_000);

  it('looks only at what the change adds', async () => {
    // Around the old key, a change; then the old key itself, removed.
    await write('old.txt', `ONE\n${key} ${marker}\nTHREE\n`);
    expect(await search()).toEqual({ key: { kind: 'none' }, marker: { kind: 'none' } });
    await write('old.txt', `ONE\nTHREE ${marker}\n`);
    expect(await search()).toMatchObject({ key: { kind: 'none' }, marker: { kind: 'found' } });
    await rename(join(folder, 'old.txt'), join(folder, 'moved.txt'));
    expect((await search()).key).toEqual({ kind: 'none' });
  }, 30_000);

  it('does not take a short setting for a key', async () => {
    await write('new.txt', `true ${marker}\n`);
    expect(await search()).toMatchObject({ key: { kind: 'none' }, marker: { kind: 'found' } });
  }, 30_000);
});

describe('addedTexts', () => {
  it('is not misled by added lines that look like headers', () => {
    const patch = [
      ...['diff --git a.txt a.txt', '--- a.txt', '+++ a.txt', '@@ -1 +1,3 @@', '-old'],
      ...['+++ b.txt', '+@@ -1 +1 @@', '+last', '\\ No newline at end of file'],
      ...['diff --git c.txt c.txt', '--- c.txt', '+++ c.txt', '@@ -4,0 +5 @@', '+c', ''],
    ].join('\n');
    expect([...addedTexts(patch)]).toEqual([
      { path: 'a.txt', text: '++ b.txt\n@@ -1 +1 @@\nlast' },
      { path: 'c.txt', text: 'c' },
    ]);
  });
});
