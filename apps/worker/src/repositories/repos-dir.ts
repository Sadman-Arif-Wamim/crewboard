import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { err, ok, type Result } from '@crewboard/kernel';
import type { Git } from '@crewboard/git';

/** Why the worker cannot host repositories; it refuses to start rather than fail each project. */
export type RepositoriesUnusable =
  /** The folder cannot be created or written, such as a volume owned by another user. */
  | { readonly kind: 'not-writable'; readonly cause: unknown }
  /** git does not run, such as an image built without it. */
  | { readonly kind: 'git-missing'; readonly cause: unknown };

/**
 * Checks, at startup, that the worker can host repositories in `dir`: it creates the folder if
 * needed, writes and removes a file there, and runs `git --version`, which it returns.
 */
export async function checkRepositoriesDir(
  deps: { readonly git: Git; readonly dir: string },
  signal: AbortSignal,
): Promise<Result<string, RepositoriesUnusable>> {
  const probe = join(deps.dir, `.crewboard-write-check-${randomUUID()}`);
  try {
    await mkdir(deps.dir, { recursive: true });
    await writeFile(probe, '', { flag: 'wx', signal });
    await rm(probe);
  } catch (cause) {
    signal.throwIfAborted();
    return err({ kind: 'not-writable', cause });
  }
  try {
    return ok((await deps.git.run(['--version'], { signal })).trim());
  } catch (cause) {
    signal.throwIfAborted();
    return err({ kind: 'git-missing', cause });
  }
}
