// The runner's side and the launcher together, over a real connection on this machine, with programs
// that run as this user. What only a container can give, other users and killing everything, is
// faked here and proved by the hostile agent's test in CI.
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findProgram } from '../find-program.ts';
import {
  allowlistedEnvironment,
  ProgramNotStarted,
  runToEnd,
  startProgram,
  type RunningProgram,
} from '../programs.ts';
import { createSandbox, SandboxOutdated, SandboxUnavailable, type Sandbox } from './client.ts';
import { createLauncher, type LauncherDeps } from './launcher.ts';
import { createFrameReader, encodeJson, helloSchema, parseJson } from './protocol.ts';

const signal = new AbortController().signal;
const node = process.execPath;
let cwd: string;
let server: Server;
let sandbox: Sandbox;
let port: number;
let running: RunningProgram | undefined;
let events: string[];
let sockets: Socket[];
let stopForDisk: ((why: string) => void) | undefined;

async function serve(overrides: Partial<LauncherDeps> = {}): Promise<void> {
  let nonces = 0;
  server = createLauncher({
    instance: 'example-instance',
    newNonce: () => `nonce-${String((nonces += 1))}`,
    start: (order, onExit) =>
      (running = startProgram({
        command: order.command,
        cwd,
        env: { ...allowlistedEnvironment(process.env), ...order.env },
        onExit,
      })),
    find: (program) => findProgram(program, undefined),
    watchDisk: (stop) => {
      stopForDisk = stop;
      return () => events.push('unwatched');
    },
    killAll: () => {
      events.push('killed');
      void running?.stop(0);
    },
    settle: () => {
      events.push('settled');
      return Promise.resolve();
    },
    emptyWorkspace: () => {
      events.push('emptied');
      return Promise.resolve();
    },
    giveUp: () => {
      events.push('gave up');
    },
    log: { warn: (_details, message) => events.push(message) },
    ...overrides,
  });
  server.on('connection', (socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  sandbox = createSandbox({
    host: '127.0.0.1',
    port,
    helloTimeoutMs: 2_000,
    recoveryTimeoutMs: 2_000,
  });
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'crewboard-sandbox-'));
  events = [];
  sockets = [];
  running = undefined;
  await serve();
});

afterEach(async () => {
  await running?.stop(0);
  server.close();
  await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
});

const inSandbox = (
  script: string,
  more: { env?: Record<string, string>; timeoutMs?: number } = {},
) =>
  runToEnd({
    command: [node, '-e', script],
    cwd,
    env: more.env ?? {},
    timeoutMs: more.timeoutMs ?? 20_000,
    maxOutputBytes: 64 * 1024,
    maxOutputChars: 16 * 1024,
    signal,
    start: sandbox.start,
  });

describe('a program started in the sandbox', () => {
  it('gets its command and variables, and answers its output and exit code', async () => {
    const run = await inSandbox(
      'console.log(process.env.EXAMPLE); console.error("to stderr"); process.exit(3)',
      { env: { EXAMPLE: 'example value' } },
    );
    expect(run).toMatchObject({ kind: 'exited', exitCode: 3 });
    expect(run.outputTail).toContain('example value\n');
    expect(run.outputTail).toContain('to stderr\n');
    // Killed as soon as it exited, and settled before the runner heard of it.
    expect(events).toEqual(['killed', 'unwatched', 'settled']);
  });

  it('reads what the runner writes, larger than a frame, and the end of it', async () => {
    const program = sandbox.start({
      command: [
        node,
        '-e',
        'let n = 0; process.stdin.on("data", (c) => (n += c.length)).on("end", () => console.log(n))',
      ],
      cwd,
      env: {},
    });
    let output = '';
    program.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    program.stdin.end(Buffer.alloc(3 * 1024 * 1024 + 1));
    expect(await program.exited).toEqual({ exitCode: 0, signal: null });
    expect(output.trim()).toBe(String(3 * 1024 * 1024 + 1));
  });

  it('is stopped at its timeout, even while it floods output nobody reads', async () => {
    expect(await inSandbox('setInterval(() => {}, 1000)', { timeoutMs: 300 })).toMatchObject({
      kind: 'timed-out',
    });
    const flood = sandbox.start({
      command: [node, '-e', 'const f = () => process.stdout.write("x".repeat(65536), f); f()'],
      cwd,
      env: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await flood.stop(200);
    expect(events.at(-1)).toBe('settled');
  }, 30_000);

  it('is killed when its files take too much disk, and its output says why', async () => {
    const run = inSandbox('setInterval(() => {}, 1000)');
    await expect.poll(() => running).toBeDefined();
    stopForDisk?.('Example: the disk is full.');
    const ended = await run;
    expect(ended).toMatchObject({ kind: 'exited' });
    expect(ended).not.toMatchObject({ exitCode: 0 });
    expect(ended.outputTail).toBe('\nExample: the disk is full.\n');
    expect(events.at(-1)).toBe('settled');
  });

  it('that does not exist is said not to have started', async () => {
    const program = sandbox.start({ command: [join(cwd, 'missing')], cwd, env: {} });
    await expect(program.exited).rejects.toBeInstanceOf(ProgramNotStarted);
    expect(events).toEqual(['unwatched', 'settled']);
  });
});

describe('the launcher', () => {
  const sleeper = () =>
    sandbox.start({ command: [node, '-e', 'setInterval(() => {}, 1000)'], cwd, env: {} });

  it('takes no connection while a program runs, so the program cannot give it an order', async () => {
    const program = sleeper();
    await expect.poll(() => running).toBeDefined();
    await expect(sandbox.greet(signal)).rejects.toBeInstanceOf(SandboxUnavailable);
    await program.stop(0);
    expect(await sandbox.greet(signal)).toEqual({
      instance: 'example-instance',
      runnerAddress: '127.0.0.1',
    });
  });

  it.each([
    { version: 1, says: /older than this runner\. Rebuild it/, outdated: true },
    { version: 3, says: /Update the runner/, outdated: false },
  ])('of version $version is told from one that is down', async ({ version, says, outdated }) => {
    const other = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.write(encodeJson('hello', { version, instance: 'i', nonce: 'n', more: true }));
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const { port: otherPort } = other.address() as AddressInfo;
    const error: unknown = await createSandbox({ host: '127.0.0.1', port: otherPort })
      .greet(signal)
      .catch((thrown: unknown) => thrown);
    other.close();
    expect(error).toBeInstanceOf(SandboxUnavailable);
    expect(error instanceof SandboxOutdated).toBe(outdated);
    expect(error).toMatchObject({ message: expect.stringMatching(says) as string });
  });

  it('obeys no order that does not repeat the value it sent on that connection', async () => {
    const socket = connect({ host: '127.0.0.1', port });
    const read = createFrameReader();
    const hello = await new Promise((resolve) => {
      socket.once('data', (chunk: Buffer) => {
        const [frame] = read(chunk);
        resolve(frame && parseJson(helloSchema, frame).nonce);
      });
    });
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.write(encodeJson('order', { kind: 'empty', nonce: `not-${String(hello)}` }));
    await closed;
    expect(events).toEqual(['closed a connection that broke the protocol']);
  });

  it('kills the program when the connection breaks, and the runner learns once that is over', async () => {
    const program = sleeper();
    await expect.poll(() => running).toBeDefined();
    for (const socket of sockets) {
      socket.destroy();
    }
    expect(await program.exited).toEqual({ exitCode: null, signal: null });
    expect(events).toContain('killed');
    expect(events.at(-1)).toBe('settled');
  });

  it('gives up, taking no more orders, when a program cannot be cleared away', async () => {
    server.close();
    await serve({ settle: () => Promise.reject(new Error('Example: still alive.')) });
    const program = sandbox.start({ command: [node, '-e', ''], cwd, env: {} });
    program.exited.catch(() => undefined);
    await expect.poll(() => events).toContain('gave up');
    await expect(sandbox.greet(signal)).rejects.toBeInstanceOf(SandboxUnavailable);
  });
});

describe('orders without a program', () => {
  it('find programs in the sandbox, and empty its workspace', async () => {
    expect(await sandbox.find([node, join(cwd, 'missing')], signal)).toEqual([node, undefined]);
    await sandbox.emptyWorkspace(signal);
    expect(events).toEqual(['emptied']);
  });

  it('fail when nothing listens, and a start is then no fault of the program’s', async () => {
    server.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(sandbox.greet(signal)).rejects.toBeInstanceOf(SandboxUnavailable);
    const program = sandbox.start({ command: [node, '-v'], cwd, env: {} });
    await expect(program.exited).rejects.toBeInstanceOf(SandboxUnavailable);
    await expect(program.stop()).rejects.toBeInstanceOf(SandboxUnavailable);
  });
});
