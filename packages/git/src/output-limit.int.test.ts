// A caller that reads what git prints, such as a diff of an agent's work, bounds how much it reads.
import { describe, expect, it } from 'vitest';
import { createGit, GitOutputTooLarge } from './git.ts';

const signal = AbortSignal.timeout(60_000);
const git = createGit({ timeoutMs: 30_000, host: process.env });

describe('the output limit', () => {
  it('answers what a command printed within the limit', async () => {
    const printed = await git.run(['version'], { signal, maxOutputBytes: 4_096 });

    expect(printed).toMatch(/^git version /);
  });

  it('stops a command that prints more than its caller allows', async () => {
    const run = git.run(['version'], { signal, maxOutputBytes: 4 });

    await expect(run).rejects.toBeInstanceOf(GitOutputTooLarge);
    await expect(run).rejects.toMatchObject({ command: 'version', maxOutputBytes: 4 });
  });
});
