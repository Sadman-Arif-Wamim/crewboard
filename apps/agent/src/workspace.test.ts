import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listFiles, maxListedBytes, maxListedNames } from './listing.ts';
import { maxFileBytes, openWorkspace, pathProblem, type AcpFiles } from './workspace.ts';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-agent-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(files: Readonly<Record<string, string>>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text);
  }
}

/** Files on the real disk; `reads` keeps the paths that were asked for. */
function acpFiles() {
  const reads: string[] = [];
  const files: AcpFiles = {
    read: (path) => {
      reads.push(path);
      return readFile(path, 'utf8');
    },
    write: async (path, text) => {
      if (path.includes('refused')) {
        throw new Error(`${path} is refused.`);
      }
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    },
  };
  return { files, reads };
}

describe('listFiles', () => {
  it('names files from the top down, without .git, node_modules and names that break a line', async () => {
    await put({
      ...{ 'z.js': '', 'a/deep/x.js': '', 'a/b.js': '', '.crewboard/pipeline.json': '' },
      ...{ '.git/config': '', 'a/node_modules/x/index.js': '', 'a/.git': 'gitdir: elsewhere' },
      'odd\u2028name.js': '',
    });
    expect(await listFiles(root)).toEqual({
      names: ['z.js', '.crewboard/pipeline.json', 'a/b.js', 'a/deep/x.js'],
      cut: false,
    });
  });

  it('neither names nor follows a link', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'crewboard-outside-'));
    try {
      await writeFile(join(outside, 'secret.txt'), '');
      // A junction needs no rights on Windows, where a link to a file does.
      await symlink(outside, join(root, 'link'), 'junction');
      await put({ 'a.js': '' });
      expect(await listFiles(root)).toEqual({ names: ['a.js'], cut: false });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('stops at the most names and at the most bytes, and says that it did', async () => {
    await put(
      Object.fromEntries(
        Array.from({ length: maxListedNames + 1 }, (_, at) => [`few/${String(at)}`, '']),
      ),
    );
    const many = await listFiles(root);
    expect(many.names).toHaveLength(maxListedNames);
    expect(many.cut).toBe(true);

    const long = 'x'.repeat(100);
    await put(
      Object.fromEntries(Array.from({ length: 200 }, (_, at) => [`${long}${String(at)}`, ''])),
    );
    const large = await listFiles(root);
    expect(large.cut).toBe(true);
    expect(Buffer.byteLength(large.names.join('\n'))).toBeLessThanOrEqual(maxListedBytes);
  });
});

describe('pathProblem', () => {
  it.each(['src/a.js', '.github/workflows/ci.yml', 'docs/a b.md', 'src/größe.ts', '..a/b'])(
    'takes %s',
    (path) => {
      expect(pathProblem(path)).toBeUndefined();
    },
  );

  it.each([
    ...['', '/etc/passwd', '../a.js', 'src/../../a.js', './a.js', 'src//a.js', 'src/'],
    ...['c:a.js', 'src\\a.js', '.git/config', 'a/.GIT/hooks/x', '.git./config', 'a\nb.js'],
    ...['node_modules/x/index.js', 'x'.repeat(201)],
  ])('refuses %j', (path) => {
    expect(pathProblem(path)).toBeDefined();
  });
});

describe('the workspace', () => {
  const limits = { writtenBytes: 1_000 };

  it('reads only what it listed, once, and gives the run’s own changes back', async () => {
    await put({ 'a.js': 'one\n', '.git/config': 'example' });
    const { files, reads } = acpFiles();
    const workspace = await openWorkspace(root, files, limits);
    expect(await workspace.read('a.js')).toBe('one\n');
    expect(await workspace.read('a.js')).toBe('one\n');
    expect(await workspace.read('.git/config')).toBeUndefined();
    expect(await workspace.read('../a.js')).toBeUndefined();
    expect(reads).toEqual([join(root, 'a.js')]);
    expect(await workspace.write('a.js', 'two\n')).toMatchObject({ ok: true });
    expect(await workspace.write('new/b.js', 'three\n')).toMatchObject({ ok: true });
    expect(await workspace.read('a.js')).toBe('two\n');
    expect(await workspace.read('new/b.js')).toBe('three\n');
    expect(await readFile(join(root, 'new/b.js'), 'utf8')).toBe('three\n');
  });

  it('refuses to change what it cannot show whole, or what is there but not listed', async () => {
    await put({
      ...{ 'large.js': 'x'.repeat(maxFileBytes + 1), 'binary.bin': 'a\0b', 'fine.js': 'x' },
      'node_modules/x/index.js': '',
    });
    await put({ 'odd\u2028name/a.js': '' });
    const workspace = await openWorkspace(root, acpFiles().files, limits);
    expect(await workspace.refusalOf('large.js')).toContain('too large');
    expect(await workspace.refusalOf('binary.bin')).toContain('not text');
    expect(await workspace.refusalOf('.git/config')).toContain('.git');
    await put({ 'later.js': '' });
    expect(await workspace.refusalOf('later.js')).toContain('there already');
    expect(await workspace.refusalOf('fine.js')).toBeUndefined();
    expect(await workspace.refusalOf('src/new.js')).toBeUndefined();
  });

  it('lets the files below picked folders be read and changed, which it did not list', async () => {
    const early = Array.from({ length: maxListedNames }, (_, at) => `a/${String(at)}.js`);
    await put(Object.fromEntries(early.map((name) => [name, ''])));
    await put({ 'z/wanted.js': 'old\n', 'z/more/b.js': 'b\n' });
    const workspace = await openWorkspace(root, acpFiles().files, limits);
    expect(workspace.names).not.toContain('z/wanted.js');
    expect(await workspace.read('z/wanted.js')).toBeUndefined();
    expect(await workspace.refusalOf('z/wanted.js')).toContain('there already');

    const below = await workspace.listBelow(['z/', 'gone/'], maxListedBytes);
    expect(below).toEqual({ names: ['z/wanted.js', 'z/more/b.js'], cut: false });
    expect(await workspace.read('z/wanted.js')).toBe('old\n');
    expect(await workspace.refusalOf('z/wanted.js')).toBeUndefined();
    // What was listed first can still be used.
    expect(await workspace.refusalOf('a/0.js')).toBeUndefined();
    expect(await workspace.listBelow(['gone/'], maxListedBytes)).toBeUndefined();
  });

  it('lets a changed file be read and changed that it did not list, but none behind a link', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'crewboard-outside-'));
    try {
      await put({ 'a.js': 'a\n' });
      const { files, reads } = acpFiles();
      const workspace = await openWorkspace(root, files, limits);
      await put({ 'later/b.js': 'b\n', '.git/config': 'x', 'odd\u{e0100}.js': '' });
      await writeFile(join(outside, 'secret.txt'), 'secret');
      await symlink(outside, join(root, 'link'), 'junction');
      const wrong = ['link/secret.txt', '../a.js', '.git/config', 'later', 'gone.js', 'a\nb.js'];
      const names = [...wrong, 'odd\u{e0100}.js', 'later/b.js', 'a.js', 'a.js'];
      expect(await workspace.admit(names)).toEqual(['later/b.js', 'a.js']);
      expect(await workspace.read('later/b.js')).toBe('b\n');
      expect(await workspace.refusalOf('later/b.js')).toBeUndefined();
      for (const name of wrong) {
        expect(await workspace.read(name)).toBeUndefined();
      }
      expect(reads).toEqual([join(root, 'later/b.js')]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('keeps a file’s line ends, unless they are mixed', async () => {
    await put({ 'crlf.txt': 'a\r\nb\r\n', 'mixed.txt': 'a\r\nb\n' });
    const workspace = await openWorkspace(root, acpFiles().files, limits);
    expect(await workspace.read('crlf.txt')).toBe('a\nb\n');
    expect(await workspace.read('mixed.txt')).toBe('a\r\nb\n');
    await workspace.write('crlf.txt', 'a\nc\n');
    expect(await readFile(join(root, 'crlf.txt'), 'utf8')).toBe('a\r\nc\r\n');
  });

  it('stops at the most it may write, and says when the runner refuses, without the path', async () => {
    const workspace = await openWorkspace(root, acpFiles().files, limits);
    expect(await workspace.write('refused.js', '')).toEqual({
      ok: false,
      error: {
        code: 'WorkspaceFailed',
        message: 'The runner did not let refused.js be written.',
      },
    });
    expect((await workspace.write('a.js', 'x'.repeat(1_000))).ok).toBe(true);
    expect(await workspace.write('b.js', 'x')).toMatchObject({ error: { code: 'LimitReached' } });
  });
});
