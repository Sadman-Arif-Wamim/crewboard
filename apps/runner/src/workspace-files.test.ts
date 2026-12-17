// The agent's file access, against a real file system: symlinks and junctions that lead out of
// the workspace are refused, as is anything under .git.
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decidePermission,
  openWorkspaceFiles,
  PathRefused,
  type PermissionOption,
  type WorkspaceFiles,
} from './workspace-files.ts';

let root: string;
let workspace: string;
let outside: string;
let files: WorkspaceFiles;

/** Links `path` to the folder `target`; a junction on Windows, which needs no privilege. */
async function linkFolder(target: string, path: string): Promise<void> {
  await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

/** Links `path` to the file `target`, or answers false where the platform will not let us. */
async function linkFile(target: string, path: string): Promise<boolean> {
  try {
    await symlink(target, path, 'file');
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') {
      return false;
    }
    throw error;
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-workspace-files-'));
  workspace = join(root, 'workspace');
  outside = join(root, 'outside');
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(join(workspace, '.git'));
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'example secret\n');
  await writeFile(join(workspace, 'src', 'lines.txt'), 'one\ntwo\nthree\nfour\n');
  files = await openWorkspaceFiles(workspace);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('reading and writing inside the workspace', () => {
  it('writes a file, making its folders, and reads it back', async () => {
    const path = join(workspace, 'src', 'deep', 'er', 'greeting.js');
    await files.writeText(path, 'export {};\n');
    expect(await readFile(path, 'utf8')).toBe('export {};\n');
    expect(await files.readText(path)).toBe('export {};\n');
    // Nothing temporary is left behind.
    expect(await readdir(join(workspace, 'src', 'deep', 'er'))).toEqual(['greeting.js']);
  });

  it('reads a range of lines, counted from 1', async () => {
    const path = join(workspace, 'src', 'lines.txt');
    expect(await files.readText(path, { line: 2, limit: 2 })).toBe('two\nthree');
    expect(await files.readText(path, { line: 3 })).toBe('three\nfour\n');
  });

  it('replaces an existing file', async () => {
    const path = join(workspace, 'src', 'lines.txt');
    await files.writeText(path, 'new\n');
    expect(await readFile(path, 'utf8')).toBe('new\n');
  });
});

describe('refusing paths outside the workspace', () => {
  it('refuses relative paths, paths that climb out, and paths elsewhere', async () => {
    for (const path of [
      'src/lines.txt',
      join(workspace, '..', 'outside', 'secret.txt'),
      join(outside, 'secret.txt'),
      workspace,
    ]) {
      await expect(files.readText(path)).rejects.toBeInstanceOf(PathRefused);
      await expect(files.writeText(path, 'x')).rejects.toBeInstanceOf(PathRefused);
      expect(await files.allows(path)).toBe(false);
    }
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('example secret\n');
  });

  it('refuses a folder link that leads out, for reading and for writing', async () => {
    await linkFolder(outside, join(workspace, 'escape'));
    await expect(files.readText(join(workspace, 'escape', 'secret.txt'))).rejects.toThrow(
      'outside the workspace',
    );
    await expect(files.writeText(join(workspace, 'escape', 'new.txt'), 'x')).rejects.toThrow(
      'outside the workspace',
    );
    await expect(
      files.writeText(join(workspace, 'escape', 'made', 'new.txt'), 'x'),
    ).rejects.toBeInstanceOf(PathRefused);
    expect(await readdir(outside)).toEqual(['secret.txt']);
  });

  it('allows a folder link that stays inside', async () => {
    await linkFolder(join(workspace, 'src'), join(workspace, 'also-src'));
    expect(await files.readText(join(workspace, 'also-src', 'lines.txt'), { limit: 1 })).toBe(
      'one',
    );
  });

  it('refuses a file link that leads out', async (context) => {
    if (!(await linkFile(join(outside, 'secret.txt'), join(workspace, 'secret.txt')))) {
      context.skip();
    }
    await expect(files.readText(join(workspace, 'secret.txt'))).rejects.toBeInstanceOf(PathRefused);
    await expect(files.writeText(join(workspace, 'secret.txt'), 'x')).rejects.toBeInstanceOf(
      PathRefused,
    );
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('example secret\n');
  });

  it('refuses anything under .git, however it is spelled', async () => {
    for (const path of [
      join(workspace, '.git', 'config'),
      join(workspace, '.git', 'hooks', 'pre-commit'),
      join(workspace, 'src', '.git', 'HEAD'),
    ]) {
      await expect(files.writeText(path, 'x')).rejects.toThrow('.git');
    }
    expect(await readdir(join(workspace, '.git'))).toEqual([]);
  });
});

describe('decidePermission', () => {
  const options: readonly PermissionOption[] = [
    { optionId: 'always', kind: 'allow_always' },
    { optionId: 'once', kind: 'allow_once' },
    { optionId: 'no', kind: 'reject_once' },
  ];

  it('allows once when every location is inside the workspace', async () => {
    const toolCall = { locations: [{ path: join(workspace, 'src', 'a.js') }] };
    expect(await decidePermission(files, { toolCall, options })).toEqual({
      outcome: 'selected',
      optionId: 'once',
    });
  });

  it('rejects a request without locations, or with one outside', async () => {
    for (const locations of [
      null,
      [],
      [{ path: join(workspace, 'src', 'a.js') }, { path: join(outside, 'secret.txt') }],
      [{ path: join(workspace, '.git', 'config') }],
    ]) {
      expect(await decidePermission(files, { toolCall: { locations }, options })).toEqual({
        outcome: 'selected',
        optionId: 'no',
      });
    }
  });

  it('cancels when it cannot answer as the rule says', async () => {
    const toolCall = { locations: [{ path: join(workspace, 'a.js') }] };
    expect(
      await decidePermission(files, {
        toolCall,
        options: [{ optionId: 'always', kind: 'allow_always' }],
      }),
    ).toEqual({ outcome: 'cancelled' });
  });
});
