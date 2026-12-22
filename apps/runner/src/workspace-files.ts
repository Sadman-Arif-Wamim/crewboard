// The files an agent may read and write through the runner (ACP's fs/read_text_file and
// fs/write_text_file), and the permissions it is granted: only what its role's contract allows
// (ADR 0044), and only inside the job's workspace. Every
// path is resolved to its real path before it is checked, so a symlink inside the workspace
// cannot reach outside it, and nothing under .git is ever touched.
//
// A limit, stated plainly: this answers what an agent asks, and nothing makes an agent ask. It is a
// program running as the runner's user, so it can open any file and start any program that user can
// without a word to the runner. Between the check and the read or write it could also swap a folder
// for a symlink. These checks keep an agent that uses ACP honestly inside its workspace and its
// role's contract. They are not a sandbox, and nothing here isolates the agent (ADR 0044).
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PermissionRefusalReason } from '@crewboard/domain';

/** The largest file the agent may read through the runner. */
export const maxReadableFileBytes = 1024 * 1024;

/** A path the agent may not use; `message` says why, and goes back to the agent. */
export class PathRefused extends Error {
  override readonly name = 'PathRefused';
  /** The rule that refused it; null when the path is allowed but the file cannot be used. */
  readonly refusal: PermissionRefusalReason | null;

  constructor(message: string, refusal: PermissionRefusalReason | null) {
    super(message);
    this.refusal = refusal;
  }
}

export interface WorkspaceFiles {
  /** The workspace's real path. */
  readonly root: string;
  /** Reads a text file, from 1-based `line` and at most `limit` lines when given. */
  readText(
    path: string,
    range?: { line?: number | null | undefined; limit?: number | null | undefined },
  ): Promise<string>;
  /** Writes a text file, making its folders; replaces the file in one step. */
  writeText(path: string, content: string): Promise<void>;
  /** Why the agent may not use `path`; null when it may: inside the workspace, not under .git. */
  refusalOf(path: string): Promise<PermissionRefusalReason | null>;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

async function existing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      return false;
    }
    throw error;
  }
}

/** What a path resolves to: its real path, and the part of it that does not exist yet. */
interface Resolved {
  /** The real path of the deepest part that exists. */
  readonly realExisting: string;
  /** The names below it that do not exist yet, outermost first. */
  readonly missing: readonly string[];
  /** Where the path really leads: `realExisting` and `missing` joined. */
  readonly real: string;
}

/** Opens the workspace's files; its real path is resolved once, here. */
export async function openWorkspaceFiles(workspace: string): Promise<WorkspaceFiles> {
  const root = await realpath(workspace);
  const caseless = process.platform === 'win32' || process.platform === 'darwin';

  async function resolveReal(path: string): Promise<Resolved> {
    if (!isAbsolute(path)) {
      throw new PathRefused(`${path} is not an absolute path.`, 'path_not_allowed');
    }
    let known = resolve(path);
    const missing: string[] = [];
    while (!(await existing(known))) {
      const parent = dirname(known);
      if (parent === known) {
        throw new PathRefused(`${path} is outside the workspace.`, 'outside_workspace');
      }
      missing.unshift(known.slice(parent.length).replace(/^[\\/]+/, ''));
      known = parent;
    }
    let realExisting: string;
    try {
      realExisting = await realpath(known);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ELOOP') {
        throw new PathRefused(
          `${path} goes through a link that leads nowhere.`,
          'path_not_allowed',
        );
      }
      throw error;
    }
    return { realExisting, missing, real: join(realExisting, ...missing) };
  }

  /** Throws unless `real` is inside the workspace and not under .git. */
  function checkInside(path: string, real: string): void {
    const inside = relative(root, real);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new PathRefused(`${path} is outside the workspace.`, 'outside_workspace');
    }
    const names = inside.split(sep).map((name) => (caseless ? name.toLowerCase() : name));
    if (names.includes('.git')) {
      throw new PathRefused(
        `${path} is under .git, which the agent may not touch.`,
        'path_not_allowed',
      );
    }
  }

  async function allowed(path: string): Promise<Resolved> {
    const resolved = await resolveReal(path);
    checkInside(path, resolved.real);
    return resolved;
  }

  return {
    root,

    readText: async (path, range) => {
      const { real, missing } = await allowed(path);
      if (missing.length > 0) {
        throw new PathRefused(`${path} does not exist.`, null);
      }
      const stats = await lstat(real);
      if (!stats.isFile()) {
        throw new PathRefused(`${path} is not a file.`, null);
      }
      if (stats.size > maxReadableFileBytes) {
        throw new PathRefused(
          `${path} is larger than ${String(maxReadableFileBytes)} bytes.`,
          null,
        );
      }
      const text = await readFile(real, 'utf8');
      const line = range?.line ?? undefined;
      const limit = range?.limit ?? undefined;
      if (line === undefined && limit === undefined) {
        return text;
      }
      const lines = text.split('\n');
      const start = Math.max(0, (line ?? 1) - 1);
      return lines.slice(start, limit === undefined ? undefined : start + limit).join('\n');
    },

    writeText: async (path, content) => {
      const { realExisting, missing, real } = await allowed(path);
      if (missing.length > 1) {
        await mkdir(join(realExisting, ...missing.slice(0, -1)), { recursive: true });
      }
      // Checked again now that its folders exist: they must still lead inside the workspace.
      const parent = await realpath(dirname(real));
      checkInside(path, join(parent, 'placeholder'));
      const target = join(parent, real.slice(dirname(real).length + 1));
      if ((await existing(target)) && !(await lstat(target)).isFile()) {
        throw new PathRefused(`${path} is not a file.`, null);
      }
      const temporary = join(parent, `.crewboard-write-${randomUUID()}`);
      try {
        await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
        // A rename replaces the name itself: a link at `target` is replaced, never followed.
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
    },

    refusalOf: async (path) => {
      try {
        await allowed(path);
        return null;
      } catch (error) {
        if (error instanceof PathRefused) {
          return error.refusal;
        }
        throw error;
      }
    },
  };
}
