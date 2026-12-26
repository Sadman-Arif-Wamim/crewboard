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

describe('what a command reads', () => {
  it('is its input to the last byte, and nothing without one', async () => {
    const args = ['hash-object', '--stdin'];
    const ofNothing = await git.run(args, { signal });
    expect(ofNothing.trim()).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    const input = Buffer.alloc(3_000_000, 'example\n');
    const whole = await git.run(args, { signal, input });
    expect(whole).not.toBe(await git.run(args, { signal, input: input.subarray(1) }));
    expect(whole).toBe(await git.run(args, { signal, input }));
  });

  it('may be left unread', async () => {
    const input = Buffer.alloc(3_000_000);
    expect(await git.run(['version'], { signal, input })).toMatch(/^git version /);
  });
});
