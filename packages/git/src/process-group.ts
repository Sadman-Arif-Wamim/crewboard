// Starts git so that stopping it stops everything it started. git does much of its work in helpers,
// such as `git-remote-https` and `index-pack`, which keep running, and writing, when only git
// itself is stopped.
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

const isWindows = process.platform === 'win32';

/** How long a stopped group may take to end by itself, as git does to remove its lock files. */
const politeStopMs = 2_000;

/** How long to wait for a killed group to be gone. The system ends it at once; this only bounds it. */
const killedWaitMs = 1_000;

/** A running program and every helper it started. */
export interface ProcessGroup {
  readonly stdout: Readable;
  readonly stderr: Readable;
  /**
   * The program's exit code once it and its output have ended, or null when a signal ended it.
   * Rejects if it could not be started.
   */
  readonly ended: Promise<number | null>;
  /**
   * Ends the program and its helpers: politely, then by force. Resolves once none is left. Safe to
   * call more than once.
   */
  stop(): Promise<void>;
}

/** Sends a signal to every process of the group; false when none is left. */
function signalGroup(leaderPid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    // A negative PID names the process group the program leads: it is started detached.
    process.kill(-leaderPid, signal);
    return true;
  } catch {
    return false;
  }
}

async function isGoneWithin(leaderPid: number, waitMs: number): Promise<boolean> {
  const deadline = performance.now() + waitMs;
  while (signalGroup(leaderPid, 0)) {
    if (performance.now() >= deadline) {
      return false;
    }
    await sleep(10);
  }
  return true;
}

async function stopPosixGroup(leaderPid: number): Promise<void> {
  signalGroup(leaderPid, 'SIGTERM');
  if (await isGoneWithin(leaderPid, politeStopMs)) {
    return;
  }
  signalGroup(leaderPid, 'SIGKILL');
  await isGoneWithin(leaderPid, killedWaitMs);
}

/** Windows has no process groups, so its own tool ends the program and all it started. */
async function stopWindowsTree(child: ChildProcess, pid: number): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  const windows = process.env['SystemRoot'];
  if (windows === undefined) {
    child.kill();
    return;
  }
  await new Promise<void>((resolve) => {
    const taskkill = join(windows, 'System32', 'taskkill.exe');
    const killer = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.once('error', () => {
      child.kill();
      resolve();
    });
    killer.once('exit', () => {
      resolve();
    });
  });
}

/** Starts a program, without a shell and with only `input` on its standard input, in its own group. */
export function startInGroup(
  file: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: Readonly<Record<string, string>>;
    readonly input?: Uint8Array;
  },
): ProcessGroup {
  const child = spawn(file, args, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: { ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    detached: !isWindows,
  });
  // It may end before it has read everything. How it ended then says why, not this.
  child.stdin.on('error', () => undefined);
  child.stdin.end(options.input);
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once('error', (error) => {
      if (child.pid === undefined) {
        reject(error);
      }
    });
    // After `exit`, and once the output streams have closed, which a helper can hold open.
    child.once('close', (exitCode) => {
      resolve(exitCode);
    });
  });
  let stopping: Promise<void> | undefined;
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    ended,
    stop: () => {
      const { pid } = child;
      if (pid === undefined) {
        return Promise.resolve();
      }
      return (stopping ??= isWindows ? stopWindowsTree(child, pid) : stopPosixGroup(pid));
    },
  };
}
