// The one place crewboard runs a program: git, always through execFile with an argument array,
// never a shell, so no project, seed or path value is ever parsed by one (ADR 0025). The worker,
// the server and the runner all use it. ESLint refuses node:child_process anywhere else in the
// apps' and packages' source.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

function isOutputOverflow(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  );
}

function hasExitCode(error: unknown): error is { code: unknown; stderr: unknown; stdout: unknown } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    'stderr' in error &&
    'stdout' in error
  );
}

/**
 * Creates a git runner. Each command stops when its caller's signal aborts or after
 * `timeoutMs`, whichever comes first. Hooks, signing, file system monitors and automatic
 * maintenance never run, so nothing is left running when it returns: see
 * `gitCommandLineSettings`.
 */
export function createGit(options: {
  readonly timeoutMs: number;
  /** The process's environment, of which only `PATH` and `SystemRoot` are passed on. */
  readonly host: Readonly<Record<string, string | undefined>>;
}): Git {
  return {
    run: async (args, { cwd, env, signal, maxOutputBytes = defaultMaxOutputBytes }) => {
      const command = args.find((arg) => !arg.startsWith('-')) ?? args[0] ?? '';
      const stopped = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]);
      try {
        const { stdout } = await execFileAsync('git', [...gitCommandLineSettings, ...args], {
          ...(cwd === undefined ? {} : { cwd }),
          env: gitEnvironment(options.host, env),
          signal: stopped,
          maxBuffer: maxOutputBytes,
          windowsHide: true,
          encoding: 'utf8',
        });
        return stdout;
      } catch (error) {
        // Stopped by the caller or the timeout: say which, rather than how the process died.
        stopped.throwIfAborted();
        if (isOutputOverflow(error)) {
          throw new GitOutputTooLarge(command, maxOutputBytes);
        }
        if (hasExitCode(error) && typeof error.code === 'number') {
          throw new GitFailed(command, error.code, String(error.stderr), String(error.stdout));
        }
        throw error;
      }
    },
  };
}
