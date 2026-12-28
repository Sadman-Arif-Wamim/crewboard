// Which files are listed below picked folders, on the real disk. The list of a whole workspace is
// tested with the workspace that uses it.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldersHere,
  isFileInside,
  listBelow,
  listFiles,
  maxListedBytes,
  maxListedNames,
} from './listing.ts';

let root: string;
let outside: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-listing-'));
  outside = await mkdtemp(join(tmpdir(), 'crewboard-outside-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

async function put(...names: readonly string[]): Promise<void> {
  for (const folder of new Set(names.map((name) => dirname(join(root, name))))) {
    await mkdir(folder, { recursive: true });
  }
  await Promise.all(names.map((name) => writeFile(join(root, name), '')));
}

/** A folder that is a link to one outside with a file in it. */
async function putLink(name: string): Promise<void> {
  await writeFile(join(outside, 'secret.txt'), '');
  // A junction needs no rights on Windows, where a link to a file does.
  await symlink(outside, join(root, name), 'junction');
}

const many = (folder: string, count: number) =>
  Array.from({ length: count }, (_, at) => `${folder}/${String(at).padStart(3, '0')}.js`);
const countIn = (names: readonly string[] | undefined, folder: string) =>
  names?.filter((name) => name.startsWith(folder)).length;

describe('listBelow', () => {
  const below = (folders: readonly string[], entries?: number) =>
    listBelow(root, folders, maxListedBytes, entries);

  it('lists the files at the top and below the folders, and no others', async () => {
    await put('README.md', 'src/a.js', 'src/deep/b.js', 'docs/c.md');
    expect(await below(['src/'])).toEqual({
      names: ['README.md', 'src/a.js', 'src/deep/b.js'],
      cut: false,
    });
  });

  it('reads the picked folders only, so what else the project holds does not count', async () => {
    await put(...many('aaa', 60), 'zzz/wanted.js');
    // Too few entries to get past the first folder, as in a project with very many files.
    const entries = 20;
    expect((await listFiles(root, entries)).names).not.toContain('zzz/wanted.js');
    expect(await below(['zzz/'], entries)).toEqual({ names: ['zzz/wanted.js'], cut: false });
  });

  it('leaves out a folder that is gone, a link, or no folder, and lists the others', async () => {
    await put('src/a.js', 'file.js', 'node_modules/x/index.js', '.git/config');
    await putLink('link');
    await putLink('src/link');
    const wrong = ['gone/', 'link/', 'src/link/', 'file.js/', 'node_modules/x/', '.git/'];
    const escaping = ['../', 'src/../../', './', '/', '', 'src'];
    expect(await below([...wrong, ...escaping, 'src/'])).toEqual({
      names: ['file.js', 'src/a.js'],
      cut: false,
    });
    expect(await below([...wrong, ...escaping])).toBeUndefined();
  });

  it('shares the room equally, gives on what is left, and says that it cut', async () => {
    await put('top.js', 'small/a.js', ...many('one', 300), ...many('two', 300));
    const listing = await below(['one/', 'small/', 'two/']);
    expect(listing?.cut).toBe(true);
    expect(listing?.names).toHaveLength(maxListedNames);
    expect(countIn(listing?.names, 'small/')).toBe(1);
    expect(countIn(listing?.names, 'one/')).toBe(199);
    expect(countIn(listing?.names, 'two/')).toBe(199);
  });

  it('leaves half of the room to the folders, however many files are at the top', async () => {
    const top = Array.from({ length: 450 }, (_, at) => `${String(at)}.js`);
    await put(...top, ...many('src', 300));
    const listing = await below(['src/']);
    expect(countIn(listing?.names, 'src/')).toBe(maxListedNames / 2);
    expect(listing?.cut).toBe(true);
  });

  it('lists a file once when one picked folder is in another', async () => {
    await put('src/a.js', 'src/deep/b.js', 'src/deep/c.js');
    const listing = await below(['src/', 'src/deep/']);
    expect(listing?.names.toSorted()).toEqual(['src/a.js', 'src/deep/b.js', 'src/deep/c.js']);
  });

  it('keeps within the bytes it is given', async () => {
    await put('README.md', ...many('src', 50));
    const listing = await listBelow(root, ['src/'], 200);
    expect(listing?.cut).toBe(true);
    expect(listing?.names).toContain('src/000.js');
    expect(Buffer.byteLength(listing?.names.join('\n') ?? '')).toBeLessThanOrEqual(200);
    expect(await listBelow(root, ['src/'], 0)).toBeUndefined();
  });

  it('says that it did not look at everything', async () => {
    await put(...many('src', 30));
    expect(await below(['src/'], 10)).toMatchObject({ cut: true });
  });
});

describe('foldersHere', () => {
  it('keeps the known folders that are here, and adds those at the top that are not known', async () => {
    await put('src/a.js', 'src/web/b.js', 'new/c.js', 'moved/d.js', 'node_modules/x.js');
    // Read by a model and seen by no person.
    await put('hidden\u{e0100}/e.js');
    await putLink('link');
    const known = ['src/', 'src/web/', 'src/gone/', 'moved/away/', 'link/', '../'];
    expect(await foldersHere(root, known)).toEqual(['src/', 'src/web/', 'moved/', 'new/']);
  });
});

describe('isFileInside', () => {
  it('takes regular files of the workspace’s own, and nothing through a link', async () => {
    await put('src/a.js', '.git/config', 'node_modules/x.js');
    await putLink('link');
    expect(await isFileInside(root, 'src/a.js')).toBe(true);
    const wrong = ['src', 'src/gone.js', 'src/a.js/b', 'link/secret.txt', '.git/config', ''];
    for (const name of [...wrong, 'node_modules/x.js', '../a.js', 'src/../src/a.js', '/src/a.js']) {
      expect(await isFileInside(root, name)).toBe(false);
    }
  });
});
