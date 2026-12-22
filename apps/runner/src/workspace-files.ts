// The files an agent may read and write through the runner (ACP's fs/read_text_file and
// fs/write_text_file), and the permissions it is granted: only what its role's contract allows
// (ADR 0044), and only inside the job's workspace. Every
// path is resolved to its real path before it is checked, so a symlink inside the workspace
// cannot reach outside it, and nothing under .git is ever touched.
//
// The runner does this in its own container, where its credential is, for an agent that is running
// and may swap a folder for a symlink at any moment (ADR 0045). So on Linux what counts is not the
// path but what was opened: a file's or folder's real path is asked of the kernel once it is open,
// and folders are then used through their open handles. Elsewhere only the paths are checked, and
// an agent quick enough could win: there is no sandbox there either.
//
// A named pipe would block whoever opens it, and a few would block all of Node's file work, the
// lease's renewal included. So files are opened without waiting, and used only if they are regular.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

const isLinux = process.platform === 'linux';

/** Never waits for a pipe's other end, and never follows a link in the last part of the path. */
const readFlags = isLinux
  ? constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
  : constants.O_RDONLY;

/** The real path of what is open, as the kernel knows it, whatever its name points at by now. */
const openedPath = (handle: FileHandle) => readlink(`/proc/self/fd/${String(handle.fd)}`);

/** An open folder. `at` names an entry of that very folder, even if its path now leads elsewhere. */
interface Folder {
  at(name: string): string;
  close(): Promise<void>;
}

/** Opens a folder, and calls `check` with where it really is. */
async function openFolder(path: string, check: (real: string) => void): Promise<Folder> {
  if (!isLinux) {
    const real = await realpath(path);
    check(real);
    return { at: (name) => join(real, name), close: () => Promise.resolve() };
  }
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    check(await openedPath(handle));
  } catch (error) {
    await handle.close();
    throw error;
  }
  return {
    at: (name) => `/proc/self/fd/${String(handle.fd)}/${name}`,
    close: () => handle.close(),
  };
}

/** The whole of an open file; undefined if it holds more than `maxBytes`, or grows past it. */
async function readUpTo(handle: FileHandle, maxBytes: number): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(64 * 1024));
    if (bytesRead === 0) {
      return Buffer.concat(chunks).toString('utf8');
    }
    total += bytesRead;
    if (total > maxBytes) {
      return undefined;
    }
    chunks.push(buffer.subarray(0, bytesRead));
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

  /** Opens the folder a file goes in, making those that are missing, each inside the last. */
  async function openParent(path: string, { realExisting, missing }: Resolved): Promise<Folder> {
    const check = (real: string) => {
      checkInside(path, join(real, 'placeholder'));
    };
    const toMake = missing.slice(0, -1);
    let folder = await openFolder(missing.length > 0 ? realExisting : dirname(realExisting), check);
    for (const name of toMake) {
      const next = folder.at(name);
      try {
        await mkdir(next).catch((error: unknown) => {
          if (errorCode(error) !== 'EEXIST') {
            throw error;
          }
        });
        const inner = await openFolder(next, check);
        await folder.close();
        folder = inner;
      } catch (error) {
        await folder.close();
        throw error;
      }
    }
    return folder;
  }

  /** Opens a file to read; a link, socket or pipe put there since the check is refused. */
  async function openToRead(path: string, real: string): Promise<FileHandle> {
    try {
      return await open(real, readFlags);
    } catch (error) {
      switch (errorCode(error)) {
        case 'ENOENT':
        case 'ENOTDIR':
          throw new PathRefused(`${path} does not exist.`, null);
        case 'ELOOP':
          throw new PathRefused(`${path} is a link.`, 'path_not_allowed');
        case 'EISDIR':
        case 'ENXIO':
          throw new PathRefused(`${path} is not a file.`, null);
        case undefined:
        default:
          throw error;
      }
    }
  }

  return {
    root,

    readText: async (path, range) => {
      const { real, missing } = await allowed(path);
      if (missing.length > 0) {
        throw new PathRefused(`${path} does not exist.`, null);
      }
      const file = await openToRead(path, real);
      let text: string | undefined;
      try {
        if (!(await file.stat()).isFile()) {
          throw new PathRefused(`${path} is not a file.`, null);
        }
        if (isLinux) {
          checkInside(path, await openedPath(file));
        }
        text = await readUpTo(file, maxReadableFileBytes);
      } finally {
        await file.close();
      }
      if (text === undefined) {
        throw new PathRefused(
          `${path} is larger than ${String(maxReadableFileBytes)} bytes.`,
          null,
        );
      }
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
      const resolved = await allowed(path);
      const parent = await openParent(path, resolved);
      try {
        const target = parent.at(basename(resolved.real));
        if ((await existing(target)) && !(await lstat(target)).isFile()) {
          throw new PathRefused(`${path} is not a file.`, null);
        }
        const temporary = parent.at(`.crewboard-write-${randomUUID()}`);
        try {
          await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
          // A rename replaces the name itself: a link at `target` is replaced, never followed.
          await rename(temporary, target);
        } finally {
          await rm(temporary, { force: true });
        }
      } finally {
        await parent.close();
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
