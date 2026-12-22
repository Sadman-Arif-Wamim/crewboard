import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  allowlistedEnvironment,
  cleanOutput,
  OutputTail,
  ProgramNotStarted,
  runToEnd,
  startProgram,
} from './programs.ts';

const node = process.execPath;
const signal = new AbortController().signal;
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'crewboard-programs-'));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

/** Runs `script` with Node to its end, with a short timeout. */
function runScript(script: string, options: { timeoutMs?: number; env?: Record<string, string> }) {
  return runToEnd({
    command: [node, '-e', script],
    cwd,
    env: options.env ?? allowlistedEnvironment(process.env),
    timeoutMs: options.timeoutMs ?? 20_000,
    maxOutputBytes: 64,
    maxOutputChars: 32,
    signal,
  });
}

describe('allowlistedEnvironment', () => {
  const host = {
    PATH: '/usr/bin',
    HOME: '/example/home',
    LANG: 'C.UTF-8',
    CREWBOARD_RUNNER_CREDENTIAL: 'crewboard_runner_example-credential',
    EXAMPLE_TOKEN: 'example-client-secret',
    EXAMPLE_PASSED: 'yes',
  };

  it('keeps only the base variables, and the names asked for', () => {
    expect(allowlistedEnvironment(host)).toEqual({
      PATH: '/usr/bin',
      HOME: '/example/home',
      LANG: 'C.UTF-8',
    });
    expect(allowlistedEnvironment(host, ['EXAMPLE_PASSED', 'EXAMPLE_MISSING'])).toMatchObject({
      EXAMPLE_PASSED: 'yes',
    });
  });

  it('refuses to pass on any of the runner’s own variables', () => {
    for (const name of ['CREWBOARD_RUNNER_CREDENTIAL', 'crewboard_runner_credential']) {
      expect(() => allowlistedEnvironment(host, [name])).toThrow('runner');
    }
  });
});

describe('runToEnd', () => {
  it('runs in the folder given, with only the allowlisted environment', async () => {
    const host = { ...process.env, CREWBOARD_RUNNER_CREDENTIAL: 'crewboard_runner_example' };
    const run = await runScript(
      'require("node:fs").writeFileSync("seen.json", JSON.stringify(Object.keys(process.env)))',
      { env: allowlistedEnvironment(host) },
    );
    expect(run).toMatchObject({ kind: 'exited', exitCode: 0 });
    const seen: unknown = JSON.parse(await readFile(join(cwd, 'seen.json'), 'utf8'));
    expect(seen).not.toContain('CREWBOARD_RUNNER_CREDENTIAL');
    expect(seen).toEqual(expect.arrayContaining(['PATH']));
  });

  it('keeps the last part of the output, without control characters', async () => {
    const run = await runScript(
      'process.stdout.write("x".repeat(200)); process.stderr.write("\\u001b[31mred\\u001b[0m\\r\\nend\\n"); process.exit(3)',
      {},
    );
    expect(run).toMatchObject({ kind: 'exited', exitCode: 3 });
    expect(run.outputTail.endsWith('[31mred[0m\nend\n')).toBe(true);
    expect(run.outputTail.length).toBeLessThanOrEqual(32);
  });

  it('stops a program that runs past its timeout', async () => {
    const run = await runScript('setInterval(() => {}, 1000)', { timeoutMs: 200 });
    expect(run.kind).toBe('timed-out');
  });

  it('refuses a command that does not exist', async () => {
    await expect(
      runToEnd({
        command: [join(cwd, 'no-such-program')],
        cwd,
        env: {},
        timeoutMs: 1_000,
        maxOutputBytes: 64,
        maxOutputChars: 32,
        signal,
      }),
    ).rejects.toBeInstanceOf(ProgramNotStarted);
  });
});

describe('startProgram', () => {
  it('stops a program that ignores SIGTERM, by killing it after the grace time', async () => {
    const program = startProgram({
      command: [node, '-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
      cwd,
      env: allowlistedEnvironment(process.env),
    });
    const exit = await program.stop(200);
    expect(exit.exitCode === 0).toBe(false);
  });
});

describe('cleanOutput and OutputTail', () => {
  it('removes control characters but newlines and tabs', () => {
    expect(cleanOutput('a\u0000b\tc\r\nd\re\u0007\u009b')).toBe('ab\tc\nd\ne');
  });

  it('keeps at least the last maxBytes bytes', () => {
    const tail = new OutputTail(4);
    for (const part of ['ab', 'cd', 'ef', 'gh']) {
      tail.push(Buffer.from(part));
    }
    const asItIs = (text: string) => text;
    expect(tail.text(10, asItIs)).toBe('efgh');
    // Redacted whole, then cut: the other order would leave a piece of what is redacted.
    expect(tail.text(2, (text) => text.replace('fgh', '--'))).toBe('--');
  });
});
