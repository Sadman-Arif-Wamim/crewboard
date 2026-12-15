// The seeds shipped with the worker: exactly the domain's list, and each one's own tests pass
// with Node's test runner alone, with no install and no network.
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedNames } from '@crewboard/domain';
import { describe, expect, it } from 'vitest';
import { seedsDir } from './create-repository.ts';

function nodeTest(cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap'], {
      cwd,
      env: { PATH: process.env['PATH'] ?? '' },
      signal: AbortSignal.timeout(60_000),
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, output });
    });
  });
}

describe('the shipped seeds', () => {
  it('are exactly the seeds the domain lists', async () => {
    const folders = (await readdir(seedsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(folders.sort()).toEqual([...seedNames].sort());
  });

  it.each(seedNames)(
    '%s needs no dependencies, and its tests pass with node --test',
    async (seed) => {
      const copy = await mkdtemp(join(tmpdir(), 'crewboard-seed-'));
      try {
        await cp(join(seedsDir, seed), copy, { recursive: true });
        const { dependencies, devDependencies } = JSON.parse(
          await readFile(join(copy, 'package.json'), 'utf8'),
        ) as { dependencies?: unknown; devDependencies?: unknown };
        expect({ dependencies, devDependencies }).toEqual({
          dependencies: undefined,
          devDependencies: undefined,
        });
        const run = await nodeTest(copy);
        expect(run.output).toMatch(/# fail 0/);
        expect(run.code).toBe(0);
      } finally {
        await rm(copy, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
