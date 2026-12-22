// Files that only the runner's own user may read: its credential (ADR 0027) and its engines'
// secrets (ADR 0046). One that others could read, or that another user owns, is refused rather than
// used, since what it holds may have leaked. Windows has no such modes, so there the checks are
// skipped.
import { open } from 'node:fs/promises';
import { err, ok, type Result } from '@crewboard/kernel';

export type PrivateFileProblem =
  | { readonly kind: 'readable-by-others'; readonly mode: number }
  | { readonly kind: 'owned-by-another-user' };

export interface PrivateFileOptions {
  /** Whether files have POSIX owners and modes. Defaults to every platform but Windows. */
  readonly posix?: boolean;
  /** The runner's own user ID. Defaults to the process's. */
  readonly uid?: number;
}

export function hasPosixModes(options: PrivateFileOptions): boolean {
  return options.posix ?? process.platform !== 'win32';
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** The file's text; undefined if there is no such file. The file checked is the file read. */
export async function readPrivateFile(
  path: string,
  options: PrivateFileOptions = {},
): Promise<Result<string | undefined, PrivateFileProblem>> {
  let file;
  try {
    file = await open(path, 'r');
  } catch (error) {
    if (isMissing(error)) {
      return ok(undefined);
    }
    throw error;
  }
  try {
    if (hasPosixModes(options)) {
      const stats = await file.stat();
      if (stats.uid !== (options.uid ?? process.getuid?.())) {
        return err({ kind: 'owned-by-another-user' });
      }
      if ((stats.mode & 0o077) !== 0) {
        return err({ kind: 'readable-by-others', mode: stats.mode & 0o777 });
      }
    }
    return ok(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}
