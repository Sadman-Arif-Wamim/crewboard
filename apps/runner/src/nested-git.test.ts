import { access, chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { emptyFolder, removeNestedGit } from './nested-git.ts';

const isWindows = process.platform === 'win32';
let root: string;
let workspace: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-nested-git-'));
  workspace = join(root, 'workspace');
  await mkdir(workspace);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('removes nested .git folders and files in any letter case, and keeps the top-level one', async () => {
  await writeFile(join(workspace, '.git'), 'gitdir: elsewhere\n');
  await mkdir(join(workspace, 'sub', '.git', 'objects'), { recursive: true });
  await mkdir(join(workspace, 'a', 'b', '.GiT'), { recursive: true });
  await writeFile(join(workspace, 'a', '.git'), 'gitdir: elsewhere\n');
  await writeFile(join(workspace, 'a', '.gitignore'), 'kept\n');

  expect(await removeNestedGit(workspace)).toEqual(['a/.git', 'a/b/.GiT', 'sub/.git']);

  expect((await readdir(workspace)).toSorted()).toEqual(['.git', 'a', 'sub']);
  expect((await readdir(join(workspace, 'a'))).toSorted()).toEqual(['.gitignore', 'b']);
  expect(await removeNestedGit(workspace)).toEqual([]);
});

it('removes a link named .git without following it, and follows no other link', async () => {
  const outside = join(root, 'outside');
  await mkdir(join(outside, '.git'), { recursive: true });
  await mkdir(join(workspace, 'sub'));
  const type = isWindows ? 'junction' : 'dir';
  await symlink(join(outside, '.git'), join(workspace, 'sub', '.git'), type);
  await symlink(outside, join(workspace, 'link'), type);

  expect(await removeNestedGit(workspace)).toEqual(['sub/.git']);
  await expect(access(join(outside, '.git'))).resolves.toBeUndefined();
});

it.skipIf(isWindows)('opens folders the agent closed to hide one', async () => {
  const inner = join(workspace, 'closed', '.git', 'inner');
  await mkdir(inner, { recursive: true });
  await writeFile(join(inner, 'config'), '');
  await chmod(inner, 0o500);
  await chmod(join(workspace, 'closed'), 0o300);

  expect(await removeNestedGit(workspace)).toEqual(['closed/.git']);
});

it('empties a folder, what is hidden in it too, and keeps the folder', async () => {
  await mkdir(join(workspace, 'a', 'b'), { recursive: true });
  await writeFile(join(workspace, 'a', 'b', 'file.txt'), 'example');
  await writeFile(join(workspace, '.git'), 'gitdir: elsewhere');
  await emptyFolder(workspace);
  expect(await readdir(workspace)).toEqual([]);
});
