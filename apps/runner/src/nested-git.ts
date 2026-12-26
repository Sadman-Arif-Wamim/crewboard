// Takes nested repositories out of a workspace (ADR 0045). git runs what a repository's own
// configuration names, such as a filter, and when a folder is a submodule `git add` in the project
// runs git inside it. An agent that writes `sub/.git` could so have the runner start any program.
// Nothing under the workspace but its top-level .git, which the runner never reads, may be named
// .git. Run it only once every process that could write to the workspace is dead.
import { chmod, readdir, rm } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const isDenied = (error: unknown) =>
  error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM');

/** Reads a folder, opening it first if its owner, the user the runner is too, had closed it. */
async function entriesOf(folder: string) {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (!isDenied(error)) {
      throw error;
    }
    await chmod(folder, 0o755);
    return readdir(folder, { withFileTypes: true });
  }
}

/** Empties a folder on this machine, opening what is closed. The folder itself stays. */
export async function emptyFolder(folder: string): Promise<void> {
  for (const entry of await entriesOf(folder)) {
    await remove(join(folder, entry.name), entry.isDirectory());
  }
}

/** Opens every folder under `root`, so that all of it can be removed. */
async function openFolders(root: string): Promise<void> {
  const folders = [root];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    await chmod(folder, 0o755);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        folders.push(join(folder, entry.name));
      }
    }
  }
}

async function remove(path: string, isFolder: boolean): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (!isDenied(error) || !isFolder) {
      throw error;
    }
    await openFolders(path);
    await rm(path, { recursive: true, force: true });
  }
}

/**
 * Removes every entry named .git below the workspace's top level: a folder, a file or a link, in
 * any letter case. Links are never followed. Answers their paths, relative to the workspace.
 */
export async function removeNestedGit(workspace: string): Promise<readonly string[]> {
  const removed: string[] = [];
  const folders = [workspace];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of await entriesOf(folder)) {
      const path = join(folder, entry.name);
      if (entry.name.toLowerCase() === '.git') {
        if (folder !== workspace) {
          await remove(path, entry.isDirectory());
          removed.push(relative(workspace, path).split(sep).join('/'));
        }
      } else if (entry.isDirectory()) {
        folders.push(path);
      }
    }
  }
  return removed.toSorted();
}
