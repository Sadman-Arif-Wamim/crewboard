// Stopping git must end its helpers too, even one that ignores the polite signal. Each test has git
// start a shell, which no code of crewboard's does, that appends to a file until something ends it.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGit, GitOutputTooLarge } from './git.ts';

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-git-group-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const beats = () => join(folder, 'beats').replaceAll('\\', '/');

async function beatsSize(): Promise<number> {
  try {
    return (await stat(beats())).size;
  } catch {
    return 0;
  }
}

/** A git command whose helper prints `printed`, then writes to the file for ever. */
function stubbornHelper(printed = ''): readonly string[] {
  const script = `trap "" TERM; printf "${printed}"; while :; do echo beat >> "${beats()}"; sleep 0.05; done`;
  return ['-c', `alias.stubborn=!${script}`, 'stubborn'];
}

async function waitForBeats(): Promise<void> {
  while ((await beatsSize()) === 0) {
    await sleep(20);
  }
}

async function expectNoMoreBeats(): Promise<void> {
  const before = await beatsSize();
  expect(before).toBeGreaterThan(0);
  await sleep(500);
  expect(await beatsSize()).toBe(before);
}

describe('stopping git', () => {
  it('has ended a helper that ignores SIGTERM by the time an aborted command returns', async () => {
    const git = createGit({ timeoutMs: 30_000, host: process.env });
    const caller = new AbortController();
    const run = git.run(stubbornHelper(), { signal: caller.signal });
    const refused = expect(run).rejects.toThrow('enough of this');
    await waitForBeats();
    caller.abort(new Error('enough of this'));

    await refused;
    await expectNoMoreBeats();
  }, 20_000);

  it('ends the helpers of a command that ran out of time', async () => {
    const git = createGit({ timeoutMs: 2_000, host: process.env });

    await expect(
      git.run(stubbornHelper(), { signal: AbortSignal.timeout(30_000) }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    await expectNoMoreBeats();
  }, 20_000);

  it('ends the helpers of a command that prints too much, or as much as its caller needs', async () => {
    const git = createGit({ timeoutMs: 30_000, host: process.env });
    const signal = AbortSignal.timeout(30_000);

    await expect(
      git.run(stubbornHelper('too much'), { signal, maxOutputBytes: 4 }),
    ).rejects.toBeInstanceOf(GitOutputTooLarge);
    await sleep(200);
    const size = await beatsSize();
    await sleep(300);
    expect(await beatsSize()).toBe(size);

    const seen: string[] = [];
    const answer = await git.run(stubbornHelper('enough'), {
      signal,
      onOutput: (chunk) => {
        seen.push(chunk.toString());
        return false;
      },
    });
    expect(answer).toBe('');
    expect(seen.join('')).toBe('enough');
    const after = await beatsSize();
    await sleep(300);
    expect(await beatsSize()).toBe(after);
  }, 20_000);
});
