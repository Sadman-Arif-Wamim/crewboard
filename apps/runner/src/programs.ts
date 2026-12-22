// The only place, besides @crewboard/git, that starts programs (ADR 0029): the agent a job runs, and
// the stage's test command. The sandbox's launcher starts them here too, as another user (ADR
// 0045). Each starts from an argument array with no shell, in the job's workspace, with an
// allowlisted environment that never holds the runner's credential, and each can be stopped: on
// POSIX its whole process group, on Windows the process itself.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { Readable, Writable } from 'node:stream';

/** The host variables a program needs to run at all: where programs are, home, temp, language. */
export const baseEnvironmentNames = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
] as const;

/** The prefix of the runner's own variables, its credential's among them: never passed on. */
const runnerPrefix = 'CREWBOARD_';

/** How long a stopped program gets to exit before it is killed. */
export const stopGraceMs = 5_000;

/**
 * The environment a program gets: the base variables and the `extra` names, taken from the host
 * where it sets them. A name of the runner's own is refused, so a misconfiguration can never pass
 * the credential on. A program in the sandbox gets no `base` ones: they describe this machine.
 */
export function allowlistedEnvironment(
  host: Readonly<Record<string, string | undefined>>,
  extra: readonly string[] = [],
  base: readonly string[] = baseEnvironmentNames,
): Record<string, string> {
  const names = [...base, ...extra];
  const kept: Record<string, string> = {};
  for (const name of names) {
    if (name.toUpperCase().startsWith(runnerPrefix)) {
      throw new Error(`${name} is the runner's own variable; a program never gets it.`);
    }
    const value = host[name];
    if (value !== undefined) {
      kept[name] = value;
    }
  }
  return kept;
}

export interface ProgramOptions {
  /** The executable and its arguments. On Windows it must name an executable, not a .cmd. */
  readonly command: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** The user to run as, when it is not the one that starts it. Only root may choose another. */
  readonly user?: { readonly uid: number; readonly gid: number };
  /**
   * Called as soon as the program itself has exited. Its children may still live and hold its
   * streams open, and `exited` waits for those.
   */
  readonly onExit?: () => void;
}

/** How a program ended: its exit code, or the signal that ended it. */
export interface ProgramExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** A program the runner started, talking over its standard streams. */
export interface RunningProgram {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Settles once the program has exited, or failed to start. */
  readonly exited: Promise<ProgramExit>;
  /**
   * Asks the program to stop, and kills it after `graceMs` if it has not. On POSIX the whole
   * process group is signalled, so the program's own children stop too; Windows signals only
   * the program itself. Resolves once it has exited.
   */
  stop(graceMs?: number): Promise<ProgramExit>;
}

/** Starts a program: on this machine, or in the sandbox. */
export type StartProgram = (options: ProgramOptions) => RunningProgram;

/** The program could not be started, such as a command that does not exist. */
export class ProgramNotStarted extends Error {
  override readonly name = 'ProgramNotStarted';
}

const isWindows = process.platform === 'win32';

function signalGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    if (!isWindows && child.pid !== undefined) {
      // A negative PID names the process group the program leads (it starts detached).
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    // Already gone between the check and the signal.
  }
}

/** Starts a program with piped standard streams. */
export function startProgram(options: ProgramOptions): RunningProgram {
  const [file, ...args] = options.command;
  const child = spawn(file, args, {
    cwd: options.cwd,
    env: { ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    // Its own process group on POSIX, so stopping it reaches its children too.
    detached: !isWindows,
    ...options.user,
  });
  if (options.onExit !== undefined) {
    child.once('exit', options.onExit);
  }
  const exited = new Promise<ProgramExit>((resolve, reject) => {
    child.once('error', (error) => {
      if (child.pid === undefined) {
        reject(new ProgramNotStarted(`Could not start ${file}: ${error.message}`));
      }
    });
    child.once('close', (exitCode, signal) => {
      resolve({ exitCode, signal });
    });
  });
  // A program that exits while the runner still writes to it must not crash the runner.
  child.stdin.on('error', () => undefined);

  let stopping: Promise<ProgramExit> | undefined;
  const stop = (graceMs = stopGraceMs) =>
    (stopping ??= (async () => {
      signalGroup(child, 'SIGTERM');
      let timer: NodeJS.Timeout | undefined;
      const killed = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          signalGroup(child, 'SIGKILL');
          resolve();
        }, graceMs);
      });
      try {
        await Promise.race([exited.then(() => undefined), killed]);
        return await exited;
      } catch {
        return { exitCode: null, signal: null };
      } finally {
        clearTimeout(timer);
      }
    })());

  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited, stop };
}

/** The last bytes of a stream of output, as text without control characters but \n and \t. */
export class OutputTail {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.chunks.length > 1 && this.bytes - (this.chunks[0]?.length ?? 0) >= this.maxBytes) {
      this.bytes -= this.chunks.shift()?.length ?? 0;
    }
  }

  /**
   * The tail, at most `maxChars` characters, cut at the start. `redact` sees it before the cut, so
   * no secret is cut into a piece that nothing recognizes.
   */
  text(maxChars: number, redact: (text: string) => string): string {
    const all = Buffer.concat(this.chunks);
    const kept = all.subarray(Math.max(0, all.length - this.maxBytes));
    return redact(cleanOutput(kept.toString('utf8'))).slice(-maxChars);
  }
}

/**
 * Output as the API takes it: line endings as \n, and every other control character, escape
 * sequences' introducers included, removed.
 */
export function cleanOutput(text: string): string {
  return (
    text
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex -- removing control characters is the point
      .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
  );
}

/** How a program run to its end finished. */
export type CompletedRun =
  | {
      readonly kind: 'exited';
      readonly exitCode: number | null;
      readonly durationMs: number;
      readonly outputTail: string;
    }
  | { readonly kind: 'timed-out'; readonly durationMs: number; readonly outputTail: string };

/**
 * Runs a program to its end with nothing on its standard input, keeping the last part of its
 * output and error streams together. It is stopped when `timeoutMs` passes or `signal` aborts.
 */
export async function runToEnd(
  options: ProgramOptions & {
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
    readonly maxOutputChars: number;
    /** Takes secrets out of the output; it is kept as it is unless given. */
    readonly redact?: (text: string) => string;
    readonly signal: AbortSignal;
    /** Where it runs; on this machine unless given. */
    readonly start?: StartProgram;
  },
): Promise<CompletedRun> {
  const started = performance.now();
  const program = (options.start ?? startProgram)(options);
  program.stdin.end();
  const tail = new OutputTail(options.maxOutputBytes);
  program.stdout.on('data', (chunk: Buffer) => {
    tail.push(chunk);
  });
  program.stderr.on('data', (chunk: Buffer) => {
    tail.push(chunk);
  });
  const timing = { timedOut: false };
  const timer = setTimeout(() => {
    timing.timedOut = true;
    void program.stop();
  }, options.timeoutMs);
  const onAbort = () => void program.stop();
  options.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const exit = await program.exited;
    const durationMs = Math.round(performance.now() - started);
    const outputTail = tail.text(options.maxOutputChars, options.redact ?? ((text) => text));
    options.signal.throwIfAborted();
    return timing.timedOut
      ? { kind: 'timed-out', durationMs, outputTail }
      : { kind: 'exited', exitCode: exit.exitCode, durationMs, outputTail };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onAbort);
  }
}
