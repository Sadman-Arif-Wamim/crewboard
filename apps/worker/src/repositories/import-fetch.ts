// How an import gets objects into a repository of its own, from an uploaded bundle (ADR 0051) or
// from a host (ADR 0053): always through the same git command, with the same limits on memory.
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ImportFailureReason } from '@crewboard/domain';
import { GitFailed, type Git } from '@crewboard/git';

/** Ends the work with a reason for the person; `prepareImport` turns it into its answer. */
export class Refused extends Error {
  override readonly name = 'Refused';
  readonly reason: ImportFailureReason;

  constructor(reason: ImportFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

/** git could not write what it fetched. That is the server's fault, and may work at the next try. */
export const isDiskFull = (stderr: string) => /No space left|quota exceeded/i.test(stderr);

/** git was sent less than the whole history, as by a shallow clone, which lacks what it was cut at. */
export const isCutOff = (stderr: string) =>
  /did not send all necessary objects|Failed to traverse parents|shallow/i.test(stderr);

/** Why git would not take the objects of a local file or repository, if they are to blame. */
function refusedFetch(error: unknown): unknown {
  if (!(error instanceof GitFailed) || isDiskFull(error.stderr)) {
    return error;
  }
  return new Refused(isCutOff(error.stderr) ? 'shallow_history' : 'damaged');
}

export interface Fetch {
  readonly gitDir: string;
  readonly source: string;
  readonly refspec: string;
  /** More `-c` settings for this fetch. */
  readonly settings?: readonly string[];
  /** More environment for this fetch. */
  readonly env?: Readonly<Record<string, string>>;
  /** What to throw for an error of git's; by default, what a bad local source means. */
  readonly refusalOf?: (error: unknown) => unknown;
}

/**
 * Fetches one ref, and no tag, into `gitDir`, keeping what arrives as one pack. It uses one thread,
 * so git rebuilds one of the files in memory at a time, not one per core.
 */
export async function fetchOne(git: Git, input: Fetch, signal: AbortSignal): Promise<void> {
  const settings = ['-c', 'fetch.unpackLimit=1', '-c', 'pack.threads=1', ...(input.settings ?? [])];
  const options = ['--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules'];
  const at = `--git-dir=${input.gitDir}`;
  try {
    await git.run([at, ...settings, 'fetch', ...options, input.source, input.refspec], {
      signal,
      ...(input.env === undefined ? {} : { env: input.env }),
    });
  } catch (error) {
    throw (input.refusalOf ?? refusedFetch)(error);
  }
}

/** git removed the file since the folder was listed. Windows says EPERM until its last user is done. */
function isGone(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && ['ENOENT', 'EPERM'].includes(String(error.code))
  );
}

/** The size of every file in `path`, each counted as `leastPerFile` bytes or more. */
export async function folderBytes(path: string, leastPerFile = 0): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(path, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      const size = await stat(join(entry.parentPath, entry.name)).then(
        (file) => file.size,
        (error: unknown) => {
          if (isGone(error)) {
            return 0;
          }
          throw error;
        },
      );
      bytes += Math.max(size, leastPerFile);
    }
  }
  return bytes;
}
