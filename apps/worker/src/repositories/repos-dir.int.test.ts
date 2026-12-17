import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGit, type Git } from '@crewboard/git';
import { checkRepositoriesDir } from './repos-dir.ts';

let scratch: string;
const git: Git = createGit({ timeoutMs: 20_000, host: process.env });
const signal = (): AbortSignal => AbortSignal.timeout(20_000);

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'crewboard-repos-check-'));
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('checkRepositoriesDir', () => {
  it('creates the folder, leaves nothing behind in it, and returns git’s version', async () => {
    const dir = join(scratch, 'repos');
    const checked = await checkRepositoriesDir({ git, dir }, signal());
    expect(checked).toEqual({ ok: true, value: expect.stringMatching(/^git version /) as unknown });
    expect(await readdir(dir)).toEqual([]);
  });

  it('reports a folder it cannot write to', async () => {
    const dir = join(scratch, 'a-file');
    await writeFile(dir, '');
    expect(await checkRepositoriesDir({ git, dir }, signal())).toMatchObject({
      ok: false,
      error: { kind: 'not-writable' },
    });
  });

  it('reports git that does not run', async () => {
    const noGit = createGit({ timeoutMs: 20_000, host: { PATH: scratch } });
    expect(await checkRepositoriesDir({ git: noGit, dir: scratch }, signal())).toMatchObject({
      ok: false,
      error: { kind: 'git-missing' },
    });
  });
});
