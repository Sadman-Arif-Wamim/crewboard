// The agent's file access, against a real file system: symlinks and junctions that lead out of
// the workspace are refused, as is anything under .git.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  maxReadableFileBytes,
  openWorkspaceFiles,
  PathRefused,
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

  it('refuses a folder, a missing file, and one larger than it may read', async () => {
    await writeFile(join(workspace, 'large.txt'), 'x'.repeat(maxReadableFileBytes + 1));
    for (const [name, why] of [
      ['src', 'not a file'],
      ['missing.txt', 'does not exist'],
      ['large.txt', 'larger than'],
    ] as const) {
      await expect(files.readText(join(workspace, name))).rejects.toThrow(why);
    }
    await expect(files.writeText(join(workspace, 'src'), 'x')).rejects.toThrow('not a file');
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
      expect(await files.refusalOf(path)).not.toBeNull();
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

describe.skipIf(process.platform !== 'linux')('while the agent is changing the workspace', () => {
  it('refuses named pipes at once, however many, and goes on working', async () => {
    const pipes = Array.from({ length: 12 }, (_, n) => join(workspace, `pipe-${String(n)}`));
    execFileSync('mkfifo', pipes);
    // More than Node's four file threads: opened to wait, these would stop all file work for good.
    const reads = await Promise.allSettled(pipes.map((pipe) => files.readText(pipe)));
    for (const read of reads) {
      expect(read).toMatchObject({ status: 'rejected', reason: { name: 'PathRefused' } });
    }
    for (const pipe of pipes) {
      await expect(files.writeText(pipe, 'x')).rejects.toBeInstanceOf(PathRefused);
    }
    expect(await files.readText(join(workspace, 'src', 'lines.txt'), { limit: 1 })).toBe('one');
  }, 10_000);

  it('never reads or writes outside when a folder is swapped for a link meanwhile', async () => {
    const [real, link, place] = ['real', 'link', 'swapped'].map((name) => join(workspace, name));
    if (real === undefined || link === undefined || place === undefined) {
      throw new Error('Expected three paths.');
    }
    await mkdir(real);
    await writeFile(join(real, 'secret.txt'), 'harmless\n');
    await symlink(outside, link);
    await rename(real, place);
    // Another process swaps the two as fast as it can, as an agent would.
    const swapper = spawn(process.execPath, [
      '-e',
      // While nothing is at `place`, a write may make a folder there: clear it and try again.
      `const { renameSync, rmSync } = require('node:fs');
       const [real, link, place] = process.argv.slice(1);
       const move = (from, to) => {
         for (;;) {
           try {
             renameSync(from, to);
             return;
           } catch {
             try { rmSync(to, { recursive: true, force: true }); } catch {}
           }
         }
       };
       console.log('swapping');
       for (;;) {
         move(place, real); move(link, place);
         move(place, link); move(real, place);
       }`,
      ...[real, link, place],
    ]);
    const exited = once(swapper, 'exit');
    try {
      await once(swapper.stdout, 'data');
      const deadline = Date.now() + 3_000;
      const seen = new Set<string>();
      while (Date.now() < deadline) {
        const path = join(place, 'secret.txt');
        seen.add(await files.readText(path).catch(() => 'refused'));
        await files.writeText(join(place, 'new.txt'), 'x').catch(() => undefined);
        await files.writeText(join(place, 'made', 'new.txt'), 'x').catch(() => undefined);
      }
      expect(seen).not.toContain('example secret\n');
      expect(await readdir(outside)).toEqual(['secret.txt']);
      // The race was really run, to the end: both sides of the swap were met.
      expect(swapper.exitCode).toBeNull();
      expect(seen).toEqual(new Set(['harmless\n', 'refused']));
    } finally {
      swapper.kill('SIGKILL');
      await exited;
    }
  }, 20_000);
});

describe('refusalOf', () => {
  it('allows a path inside, and says which rule refuses any other', async () => {
    await linkFolder(outside, join(workspace, 'escape'));
    expect(await files.refusalOf(join(workspace, 'src', 'new.js'))).toBeNull();
    for (const [path, refusal] of [
      [join(outside, 'secret.txt'), 'outside_workspace'],
      [join(workspace, 'escape', 'secret.txt'), 'outside_workspace'],
      [join(workspace, '.git', 'config'), 'path_not_allowed'],
      ['src/lines.txt', 'path_not_allowed'],
    ] as const) {
      expect(await files.refusalOf(path), path).toBe(refusal);
    }
  });
});
