// The project's files as the run sees them. Their text comes and goes over ACP only, so the runner
// decides on every read and write. Only a file that was listed, or that the work changed, is read,
// and only a small one is taken; what was read is kept, with the run's own changes in it.
import { join } from 'node:path';
import { err, ok, type Result } from '@crewboard/kernel';
import type { RunFailure } from './limits.ts';
import {
  foldersHere,
  isFileInside,
  listBelow,
  listFiles,
  nameExists,
  type Listing,
} from './listing.ts';

/** A larger file is named to the model but neither shown nor changed. */
export const maxFileBytes = 16 * 1024;
const maxPathLength = 200;

/** ACP's file system methods, with absolute paths. Both reject when the runner refuses. */
export interface AcpFiles {
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
}

export interface Workspace {
  readonly names: readonly string[];
  /** Whether there are more files than `names` lists. */
  readonly cut: boolean;
  /** The folders of `known` that are here, and those at the top that it lacks. */
  foldersHere(known: readonly string[]): Promise<readonly string[]>;
  /**
   * Lists the files at the top and below these folders, which can then be read and changed like
   * those of `names`. Undefined if there is none below them. The list takes at most `mostBytes`.
   */
  listBelow(folders: readonly string[], mostBytes: number): Promise<Listing | undefined>;
  /**
   * The ones of `names` that are files of the workspace's own, which can then be read and changed
   * too. The names are not to be trusted: whoever did the work chose them.
   */
  admit(names: readonly string[]): Promise<readonly string[]>;
  /** A listed file's text with LF line ends; undefined if it cannot be used. */
  read(name: string): Promise<string | undefined>;
  /** Why the run may not write a file by this name; undefined if it may. */
  refusalOf(name: string): Promise<string | undefined>;
  /** Writes a whole file, with the line ends it had. */
  write(name: string, text: string): Promise<Result<void, RunFailure>>;
}

/** What is wrong with a path the model gave, before anything is looked up. */
export function pathProblem(path: string): string | undefined {
  const parts = path.split('/');
  // The runner has the last word (ADR 0044); this says early, and in words for the model, what it
  // would refuse, and what would mean something else on another system.
  if (path.length > maxPathLength || !/^[^\p{C}\p{Zl}\p{Zp}\\:*?"<>|]+$/u.test(path)) {
    return 'a path must be short, use forward slashes and have no special characters.';
  }
  if (parts.some((part) => part === '' || /^\.{1,2}$|[. ]$/.test(part))) {
    return 'a path must be relative to the project’s folder, without "." or "..".';
  }
  if (parts.some((part) => ['.git', 'node_modules'].includes(part.toLowerCase()))) {
    return 'files in .git and node_modules are not to be changed.';
  }
  return undefined;
}

export async function openWorkspace(
  root: string,
  files: AcpFiles,
  limits: { readonly writtenBytes: number },
): Promise<Workspace> {
  const { names, cut } = await listFiles(root);
  const listed = new Set(names);
  const texts = new Map<string, string | undefined>();
  const crlf = new Set<string>();
  let written = 0;

  async function read(name: string): Promise<string | undefined> {
    if (!listed.has(name)) {
      return undefined;
    }
    if (!texts.has(name)) {
      const text = await files.read(join(root, name)).catch(() => undefined);
      const usable =
        text !== undefined &&
        Buffer.byteLength(text) <= maxFileBytes &&
        // Not text: its bytes would not survive being read and written.
        !/[\0\uFFFD]/.test(text);
      // Only when every line ends so: otherwise the \r are the file's own business.
      if (usable && text.includes('\r\n') && !/(^|[^\r])\n/.test(text)) {
        crlf.add(name);
      }
      texts.set(name, usable ? (crlf.has(name) ? text.replaceAll('\r\n', '\n') : text) : undefined);
    }
    return texts.get(name);
  }

  return {
    names,
    cut,
    foldersHere: (known) => foldersHere(root, known),
    listBelow: async (folders, mostBytes) => {
      const below = await listBelow(root, folders, mostBytes);
      below?.names.forEach((name) => listed.add(name));
      return below;
    },
    admit: async (some) => {
      const admitted: string[] = [];
      for (const name of new Set(some)) {
        // By the rules for writing, so that whatever is shown can also be corrected.
        if (
          listed.has(name) ||
          (pathProblem(name) === undefined && (await isFileInside(root, name)))
        ) {
          listed.add(name);
          admitted.push(name);
        }
      }
      return admitted;
    },
    read,
    refusalOf: async (name) => {
      const problem = pathProblem(name);
      if (problem !== undefined) {
        return problem;
      }
      if (listed.has(name)) {
        return (await read(name)) === undefined
          ? 'it is too large to change here, or is not text.'
          : undefined;
      }
      return (await nameExists(root, name))
        ? 'something by that name is there already, and is not in the list of files.'
        : undefined;
    },
    write: async (name, text) => {
      const whole = crlf.has(name) ? text.replaceAll('\n', '\r\n') : text;
      written += Buffer.byteLength(whole);
      if (written > limits.writtenBytes) {
        return err({
          code: 'LimitReached',
          message: `The run wrote ${String(limits.writtenBytes)} bytes, the most it may, and was not done.`,
        });
      }
      try {
        await files.write(join(root, name), whole);
      } catch {
        // The runner's own words hold the workspace's path, and its log has them.
        return err({
          code: 'WorkspaceFailed',
          message: `The runner did not let ${name} be written.`,
        });
      }
      listed.add(name);
      texts.set(name, text);
      return ok(undefined);
    },
  };
}
