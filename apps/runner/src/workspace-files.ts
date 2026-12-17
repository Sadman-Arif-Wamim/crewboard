// The files an agent may read and write through the runner (ACP's fs/read_text_file and
// fs/write_text_file), and the permissions it is granted: only inside the job's workspace. Every
// path is resolved to its real path before it is checked, so a symlink inside the workspace
// cannot reach outside it, and nothing under .git is ever touched.
//
// A limit, stated plainly: the agent is a program running as the runner's user, with the
// workspace as its folder, and between the check and the read or write it could swap a folder
// for a symlink (a time-of-check to time-of-use race). These checks keep an agent that uses ACP
// honestly inside its workspace; they are not a sandbox. Phase 2 runs agents in containers.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** The largest file the agent may read through the runner. */
export const maxReadableFileBytes = 1024 * 1024;

/** A path the agent may not use; `message` says why, and goes back to the agent. */
export class PathRefused extends Error {
  override readonly name = 'PathRefused';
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
  /** Whether `path` is a path the agent may use: inside the workspace, not under .git. */
  allows(path: string): Promise<boolean>;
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
      throw new PathRefused(`${path} is not an absolute path.`);
    }
    let known = resolve(path);
    const missing: string[] = [];
    while (!(await existing(known))) {
      const parent = dirname(known);
      if (parent === known) {
        throw new PathRefused(`${path} is outside the workspace.`);
      }
      missing.unshift(known.slice(parent.length).replace(/^[\\/]+/, ''));
      known = parent;
    }
    let realExisting: string;
    try {
      realExisting = await realpath(known);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ELOOP') {
        throw new PathRefused(`${path} goes through a link that leads nowhere.`);
      }
      throw error;
    }
    return { realExisting, missing, real: join(realExisting, ...missing) };
  }

  /** Throws unless `real` is inside the workspace and not under .git. */
  function checkInside(path: string, real: string): void {
    const inside = relative(root, real);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new PathRefused(`${path} is outside the workspace.`);
    }
    const names = inside.split(sep).map((name) => (caseless ? name.toLowerCase() : name));
    if (names.includes('.git')) {
      throw new PathRefused(`${path} is under .git, which the agent may not touch.`);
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
        throw new PathRefused(`${path} does not exist.`);
      }
      const stats = await lstat(real);
      if (!stats.isFile()) {
        throw new PathRefused(`${path} is not a file.`);
      }
      if (stats.size > maxReadableFileBytes) {
        throw new PathRefused(`${path} is larger than ${String(maxReadableFileBytes)} bytes.`);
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
        throw new PathRefused(`${path} is not a file.`);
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

    allows: async (path) => {
      try {
        await allowed(path);
        return true;
      } catch (error) {
        if (error instanceof PathRefused) {
          return false;
        }
        throw error;
      }
    },
  };
}

/** A permission option an agent offers, as ACP describes it. */
export interface PermissionOption {
  readonly optionId: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

/** What a permission request asks about, as ACP describes it. */
export interface PermissionRequest {
  readonly toolCall: { readonly locations?: readonly { readonly path: string }[] | null };
  readonly options: readonly PermissionOption[];
}

export type PermissionOutcome =
  { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' };

/**
 * The strict rule: a request is allowed only when it names at least one location and every one
 * is inside the workspace. Anything else, a command without locations included, is denied.
 * Answers "allow once" or "reject once", never "always", so each request is decided afresh.
 */
export async function decidePermission(
  files: WorkspaceFiles,
  request: PermissionRequest,
): Promise<PermissionOutcome> {
  const locations = request.toolCall.locations ?? [];
  const allow =
    locations.length > 0 &&
    (await Promise.all(locations.map((location) => files.allows(location.path)))).every(Boolean);
  const wanted: readonly PermissionOption['kind'][] = allow
    ? ['allow_once']
    : ['reject_once', 'reject_always'];
  const option = wanted
    .map((kind) => request.options.find((offered) => offered.kind === kind))
    .find((offered) => offered !== undefined);
  if (option !== undefined) {
    return { outcome: 'selected', optionId: option.optionId };
  }
  // Allowed but only "always" offered, or nothing to reject with: refuse by cancelling.
  return { outcome: 'cancelled' };
}
