// The one place crewboard runs a program: git, always started with an argument array, never a
// shell, so no project, seed or path value is ever parsed by one (ADR 0025). The worker, the server
// and the runner all use it. ESLint refuses node:child_process anywhere else in the apps' and
// packages' source.
import { startInGroup, type ProcessGroup } from './process-group.ts';

/** The identity on every commit crewboard makes. `.invalid` can never be a real mail domain. */
export const gitIdentity = { name: 'crewboard', email: 'crewboard@crewboard.invalid' } as const;

/**
 * Nothing, as git reads a path. Git maps `/dev/null` to the null device on Windows too, where it
 * refuses Node's `os.devNull` (`\\.\nul`).
 */
export const gitNullPath = '/dev/null';

/**
 * The most output one command may print unless its caller says otherwise. Most print an object ID;
 * a conflict lists its files.
 */
const defaultMaxOutputBytes = 1024 * 1024;

/** How much of a command's error output is kept: its end, which says why it failed. */
const keptErrorBytes = 64 * 1024;

/**
 * A git command printed more than its caller allows, and was stopped. Nothing it printed is kept:
 * the caller asked for all of it or none.
 */
export class GitOutputTooLarge extends Error {
  override readonly name = 'GitOutputTooLarge';
  /** The subcommand, such as `diff`; never its arguments, which hold paths. */
  readonly command: string;
  readonly maxOutputBytes: number;

  constructor(command: string, maxOutputBytes: number) {
    super(`git ${command} printed more than ${String(maxOutputBytes)} bytes.`);
    this.command = command;
    this.maxOutputBytes = maxOutputBytes;
  }
}

/** A git command that ran and exited with a failure. */
export class GitFailed extends Error {
  override readonly name = 'GitFailed';
  /** The subcommand, such as `update-ref`; never its arguments, which hold paths. */
  readonly command: string;
  readonly exitCode: number;
  readonly stderr: string;
  /** What it printed before it failed: `merge-tree` reports a conflict here, with exit code 1. */
  readonly stdout: string;

  constructor(command: string, exitCode: number, stderr: string, stdout = '') {
    super(
      `git ${command} failed with exit code ${String(exitCode)}: ${stderr.trim().slice(0, 500)}`,
    );
    this.command = command;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

export interface GitRunOptions {
  /** Defaults to the process's own working folder. */
  readonly cwd?: string;
  /** Added to the minimal environment, such as `GIT_INDEX_FILE` or a commit's dates. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * The most the command may print, in bytes: 1 MiB unless set. A command that prints more is
   * stopped, and `run` throws `GitOutputTooLarge`.
   */
  readonly maxOutputBytes?: number;
  /**
   * Reads what the command prints as it prints it, for output too large to hold. `run` then keeps
   * none of it and answers an empty string. Returning false stops the command, which is no failure.
   * Between two chunks, the process's other work gets a turn.
   */
  readonly onOutput?: (chunk: Buffer) => boolean;
  /** What the command reads, such as a list of names. It reads nothing without it. */
  readonly input?: Uint8Array;
  readonly signal: AbortSignal;
}

/** Runs git commands on crewboard's repositories. */
export interface Git {
  /**
   * Runs `git <args>` and returns what it printed. Throws `GitFailed` if it exits non-zero, and
   * `GitOutputTooLarge` if it prints more than allowed.
   */
  run(args: readonly string[], options: GitRunOptions): Promise<string>;
}

/**
 * The most memory git may ask for at once. A pack of a few kilobytes can hold a file that takes
 * gigabytes to rebuild, and git rebuilds it before anything can look at its size. git never packs a
 * file of over 512 MiB that way itself, and streams larger ones, so honest repositories stay below.
 */
export const gitAllocationLimit = '640m';

/**
 * The whole environment git runs with. Nothing else of the process's environment reaches it, so
 * no configuration, credential helper, pager or identity of the host can change what it writes.
 * `PATH` finds git; Windows also needs `SystemRoot` to start it.
 */
export function gitEnvironment(
  host: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const name of ['PATH', 'SystemRoot']) {
    const value = host[name];
    if (value !== undefined) {
      kept[name] = value;
    }
  }
  return {
    ...kept,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitNullPath,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1',
    // Not in git's documentation, so an import's test checks that git still obeys it.
    GIT_ALLOC_LIMIT: gitAllocationLimit,
    GIT_AUTHOR_NAME: gitIdentity.name,
    GIT_AUTHOR_EMAIL: gitIdentity.email,
    GIT_COMMITTER_NAME: gitIdentity.name,
    GIT_COMMITTER_EMAIL: gitIdentity.email,
    ...extra,
  };
}

/**
 * Settings given on every command line, which outrank every configuration file, a repository's
 * own included: no hook runs, no commit or tag is signed, and no file system monitor program
 * starts, whatever a repository's configuration says. Runners work on people's own computers, so
 * nothing of theirs may shape what crewboard runs or commits.
 *
 * No automatic maintenance runs either. By default `git fetch`, `git commit` and others end by
 * starting `git maintenance run --auto` or `git gc --auto`, which detaches where the system
 * allows it and keeps writing into the repository after the command has returned: past the
 * caller's timeout, and racing the next write or the folder's removal. So automatic maintenance
 * is off, and would stay in the foreground if anything started it. No git process outlives its
 * call.
 */
export const gitCommandLineSettings: readonly string[] = [
  '-c',
  `core.hooksPath=${gitNullPath}`,
  '-c',
  'commit.gpgSign=false',
  '-c',
  'tag.gpgSign=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'maintenance.auto=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.autoDetach=false',
  '-c',
  'gc.autoDetach=false',
];

/** The end of a stream of output, at most about `keptErrorBytes` of it. */
function outputTail(): { push(chunk: Buffer): void; text(): string } {
  let kept = Buffer.alloc(0);
  return {
    push: (chunk) => {
      const joined = Buffer.concat([kept, chunk]);
      kept = joined.subarray(Math.max(0, joined.length - keptErrorBytes));
    },
    text: () => kept.toString('utf8'),
  };
}

/** Why a command was stopped before it ended by itself. */
type Stopped = 'aborted' | 'overflowed' | 'enough';

/**
 * Creates a git runner. Each command stops when its caller's signal aborts or after
 * `timeoutMs`, whichever comes first, and so does every helper it started: `run` returns only
 * once they have ended, so nothing still writes to a folder its caller then removes. Hooks,
 * signing, file system monitors and automatic maintenance never run: see `gitCommandLineSettings`.
 */
export function createGit(options: {
  readonly timeoutMs: number;
  /** The process's environment, of which only `PATH` and `SystemRoot` are passed on. */
  readonly host: Readonly<Record<string, string | undefined>>;
}): Git {
  return {
    run: async (args, runOptions) => {
      const { cwd, env, signal, onOutput, input } = runOptions;
      const { maxOutputBytes = defaultMaxOutputBytes } = runOptions;
      const command = args.find((arg) => !arg.startsWith('-')) ?? args[0] ?? '';
      const stopSignal = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]);
      stopSignal.throwIfAborted();
      const group: ProcessGroup = startInGroup('git', [...gitCommandLineSettings, ...args], {
        ...(cwd === undefined ? {} : { cwd }),
        ...(input === undefined ? {} : { input }),
        env: gitEnvironment(options.host, env),
      });
      // An object, not a `let`: listeners change it, which narrowing cannot see.
      const state: { stopped?: Stopped } = {};
      const stop = (why: Stopped) => {
        state.stopped ??= why;
        void group.stop();
      };
      const onAbort = () => {
        stop('aborted');
      };
      stopSignal.addEventListener('abort', onAbort, { once: true });
      const printed: Buffer[] = [];
      let printedBytes = 0;
      const errors = outputTail();
      group.stdout.on('data', (chunk: Buffer) => {
        if (state.stopped !== undefined) {
          return;
        }
        if (onOutput !== undefined) {
          if (!onOutput(chunk)) {
            stop('enough');
            return;
          }
          // Long output often arrives faster than it is read, chunk after chunk in one go. The rest
          // of the process gets a turn after each.
          group.stdout.pause();
          setImmediate(() => {
            group.stdout.resume();
          });
          return;
        }
        printedBytes += chunk.length;
        if (printedBytes > maxOutputBytes) {
          stop('overflowed');
          return;
        }
        printed.push(chunk);
      });
      group.stderr.on('data', (chunk: Buffer) => {
        errors.push(chunk);
      });
      try {
        const exitCode = await group.ended;
        if (state.stopped !== undefined) {
          await group.stop();
        }
        switch (state.stopped) {
          case 'aborted':
            // By the caller or the timeout: say which, rather than how the process died.
            stopSignal.throwIfAborted();
            break;
          case 'overflowed':
            throw new GitOutputTooLarge(command, maxOutputBytes);
          case 'enough':
            return '';
          case undefined:
            break;
        }
        const stdout = Buffer.concat(printed).toString('utf8');
        if (exitCode !== 0) {
          throw exitCode === null
            ? new Error(`git ${command} was ended by a signal.`)
            : new GitFailed(command, exitCode, errors.text(), stdout);
        }
        return stdout;
      } finally {
        stopSignal.removeEventListener('abort', onAbort);
      }
    },
  };
}
