import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { utf8Bytes } from '../stage-job/utf8.ts';
import {
  folderTreeDrawer,
  maxShownSubfolders,
  maxTreeBytes,
  maxTreeDepth,
  maxTreeFolders,
  type FolderTree,
} from './folder-tree.ts';

/** The tree of these files, which are put in the order git lists them. */
function treeOf(paths: readonly string[]): FolderTree {
  const drawer = folderTreeDrawer();
  for (const path of [...paths].sort((a, b) => (a < b ? -1 : 1))) {
    drawer.add(path);
  }
  return drawer.finish();
}

const lines = ({ folders }: FolderTree) =>
  folders.map(({ path, files, hidden }) => `${path} ${String(files)} ${String(hidden)}`);

const many = <T>(count: number, name: (at: number) => T) =>
  Array.from({ length: count }, (_, at) => name(at));

describe('folderTreeDrawer', () => {
  it('counts the files of each folder, those below it included', () => {
    const tree = treeOf(['README.md', 'src/a.ts', 'src/b.ts', 'src/web/c.ts', 'test/a.ts']);
    expect(lines(tree)).toEqual(['src 3 0', 'src/web 1 0', 'test 1 0']);
    expect(tree).toMatchObject({ files: 5, hidden: 0, unnamed: 0 });
  });

  it('is empty for a project without folders, and for one without files', () => {
    expect(treeOf(['a', 'b'])).toEqual({ files: 2, folders: [], hidden: 0, unnamed: 0 });
    expect(treeOf([])).toEqual({ files: 0, folders: [], hidden: 0, unnamed: 0 });
  });

  it('lists a folder’s subfolders right after it, whatever other names are like', () => {
    const tree = treeOf(['app/a', 'app/x/a', 'app-old/a', 'app.old/a']);
    expect(tree.folders.map(({ path }) => path)).toEqual(['app-old', 'app.old', 'app', 'app/x']);
  });

  it('shows folders that hold only one more as one', () => {
    expect(lines(treeOf(['src/main/java/com/A.java', 'src/main/java/com/x/B.java']))).toEqual([
      'src/main/java/com 2 0',
      'src/main/java/com/x 1 0',
    ]);
    // A file of its own keeps a folder apart, and so does a second subfolder.
    expect(lines(treeOf(['src/a', 'src/main/b']))).toEqual(['src 2 0', 'src/main 1 0']);
    expect(lines(treeOf(['src/a/x', 'src/b/x']))).toEqual(['src 2 0', 'src/a 1 0', 'src/b 1 0']);
  });

  it('tells folders of the same name apart', () => {
    expect(lines(treeOf(['a/src/x', 'a/y', 'b/src/x', 'b/y']))).toEqual([
      ...['a 2 0', 'a/src 1 0', 'b 2 0', 'b/src 1 0'],
    ]);
  });

  it('keeps the largest subfolders of a folder with too many, and counts the others', () => {
    const files = many(60, (at) => `lib/d${String(at).padStart(2, '0')}/x`);
    const tree = treeOf(['lib/x', ...files, 'lib/d59/y', 'lib/d58/y']);
    const names = tree.folders.map(({ path }) => path);
    expect(names).toHaveLength(1 + maxShownSubfolders);
    expect(names).toEqual(expect.arrayContaining(['lib/d59', 'lib/d58', 'lib/d00', 'lib/d47']));
    expect(names).not.toContain('lib/d48');
    expect(tree.folders[0]).toEqual({ path: 'lib', files: 63, hidden: 10 });
  });

  it('does not let one huge folder push out the others', () => {
    const huge = many(400, (at) => `generated/a${String(at)}/b${String(at % 7)}/x`);
    const deep = many(300, (at) => `generated/z/c${String(at)}/d/x`);
    const tree = treeOf([...huge, ...deep, 'docs/x', 'src/x', 'src/web/x', 'src/web/ui/x']);
    const names = tree.folders.map(({ path }) => path);
    expect(names).toEqual(expect.arrayContaining(['docs', 'src', 'src/web', 'src/web/ui']));
    expect(tree.folders.find(({ path }) => path === 'generated')?.files).toBe(700);
  });

  it('counts hidden folders the same, whether they were forgotten early or left out late', () => {
    const files = many(9, (a) => many(40, (b) => `top/a${String(a)}/b${String(b)}/x`)).flat();
    const tree = treeOf([...files, 'x/x']);
    const shown = tree.folders.filter(({ path }) => path.split('/').length === 3).length;
    const hidden = tree.folders.reduce((sum, folder) => sum + folder.hidden, 0);
    expect(shown + hidden).toBe(9 * 40);
    expect(shown).toBeGreaterThan(100);
  });

  it('counts files below the deepest level in the last folder it can show', () => {
    const deep = many(maxTreeDepth + 3, (at) => `d${String(at)}`);
    const tree = treeOf([`${deep.join('/')}/x`, 'd0/y']);
    expect(lines(tree)).toEqual(['d0 2 0', `${deep.slice(0, maxTreeDepth).join('/')} 1 0`]);
  });

  it.each([
    ['a line break', 'bad\nsrc/web 99'],
    ['a control character', 'bad\u001b[2J'],
    ['a text direction mark', 'bad\u202egnp'],
    ['a line separator', 'bad\u2028name'],
    ['a hidden character', 'bad\u{e0100}name'],
    ['bytes that are not UTF-8', 'bad\uFFFD'],
    ['a very long name', 'x'.repeat(256)],
  ])('counts a folder with %s, and never names it', (_what, name) => {
    const tree = treeOf([`${name}/x`, `${name}/deep/x`, `src/${name}/x`, 'src/y']);
    expect(tree).toEqual({
      ...{ files: 4, hidden: 0, unnamed: 2 },
      folders: [{ path: 'src', files: 2, hidden: 0 }],
    });
  });

  it('passes over a name too long for the room left, and shows the next', () => {
    const long = many(40, (at) => `${'x'.repeat(250)}${String(at).padStart(2, '0')}/a`);
    const tree = treeOf([...long, ...long.map((path) => `${path}b`), 'z/a']);
    expect(tree.folders.map(({ path }) => path)).toContain('z');
    expect(tree.hidden).toBe(41 - tree.folders.length);
  });

  it('stays within its limits, and adds up, for any files', () => {
    const name = fc.oneof(
      fc.constantFrom('a', 'b', 'c', 'src', 'lib'),
      fc.string({ unit: 'binary', minLength: 1, maxLength: 60 }).map((s) => s.replaceAll('/', '_')),
    );
    const path = fc.array(name, { minLength: 1, maxLength: 16 }).map((names) => names.join('/'));
    fc.assert(
      fc.property(fc.uniqueArray(path, { maxLength: 400 }), (paths) => {
        const tree = treeOf(paths);
        expect(tree.files).toBe(paths.length);
        expect(tree.folders.length).toBeLessThanOrEqual(maxTreeFolders);
        expect(utf8Bytes(JSON.stringify(tree.folders))).toBeLessThanOrEqual(maxTreeBytes + 1);
        const files = new Map(tree.folders.map((folder) => [folder.path, folder.files]));
        expect(files.size).toBe(tree.folders.length);
        for (const [folder, count] of files) {
          expect(folder).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
          expect(count).toBe(paths.filter((file) => file.startsWith(`${folder}/`)).length);
        }
      }),
      { numRuns: 60 },
    );
  });
});
