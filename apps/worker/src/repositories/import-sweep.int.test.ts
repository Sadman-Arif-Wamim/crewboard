import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { importLifetimeMs } from '@crewboard/domain';
import { importUploadPath } from '@crewboard/git';
import { ImportId, OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importScratchName } from './import-repository.ts';
import { sweepImportFiles } from './import-sweep.ts';

const nowEpochMs = 1_800_000_000_000;
const clock = createManualClock({ startEpochMs: nowEpochMs });
const ids = createSeededIdGenerator(clock, createSeededRandom(54));
const orgId = OrgId.generate(ids);
const [running, ended] = [ImportId.generate(ids), ImportId.generate(ids)];

let reposDir: string;
beforeEach(async () => {
  reposDir = await mkdtemp(join(tmpdir(), 'crewboard-sweep-'));
});
afterEach(async () => {
  await rm(reposDir, { recursive: true, force: true });
});

const setAge = (path: string, ageMs: number) => {
  const seconds = (nowEpochMs - ageMs) / 1_000;
  return utimes(path, seconds, seconds);
};
async function aFile(path: string, ageMs: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'example');
  await setAge(path, ageMs);
}
async function aFolder(name: string, ageMs: number): Promise<void> {
  const path = join(reposDir, '.tmp', name);
  await mkdir(join(path, 'objects'), { recursive: true });
  await setAge(path, ageMs);
}
const sweep = () =>
  sweepImportFiles(
    {
      ...{ reposDir, clock },
      runningImports: (asked) => Promise.resolve(new Set(asked === orgId ? [running] : [])),
    },
    AbortSignal.timeout(10_000),
  );

describe('sweepImportFiles', () => {
  it('removes what a crash left, and keeps what is new or still being imported', async () => {
    const old = importLifetimeMs + 1_000;
    const uploads = join(reposDir, '.uploads', orgId);
    await aFile(importUploadPath(reposDir, orgId, running), old);
    await aFile(importUploadPath(reposDir, orgId, ended), old);
    await aFile(join(uploads, 'cut-off.part'), old);
    await aFile(join(uploads, 'arriving.part'), 1_000);
    await aFolder(importScratchName({ orgId, importId: running }), old);
    await aFolder(importScratchName({ orgId, importId: ended }), old);
    await aFolder('init-old', old);
    await aFolder('init-new', 1_000);
    const repository = join(reposDir, orgId, 'project.git', 'HEAD');
    await aFile(repository, old);

    expect(await sweep()).toEqual({ uploads: 2, scratch: 2 });
    expect((await readdir(uploads)).toSorted()).toEqual(
      [`${running}.bundle`, 'arriving.part'].toSorted(),
    );
    expect((await readdir(join(reposDir, '.tmp'))).toSorted()).toEqual(
      [importScratchName({ orgId, importId: running }), 'init-new'].toSorted(),
    );
    expect(await readdir(dirname(repository))).toEqual(['HEAD']);
  });

  it('finds nothing to do before the first import', async () => {
    expect(await sweep()).toEqual({ uploads: 0, scratch: 0 });
  });
});
