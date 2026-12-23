// The names of the workspace's files. ACP can read and write a file but not list a folder, so this
// is the one place where the agent looks at the disk itself (ADR 0047): names only, and never
// through a link. What a file holds is read over ACP, where the runner decides.
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** The most names the model is shown, and the most bytes they may take together. */
export const maxListedNames = 400;
export const maxListedBytes = 12 * 1024;
/** How many entries are looked at in all, however few of them can be listed. */
const maxSeenEntries = 20_000;

const skippedFolders = new Set(['.git', 'node_modules']);
/** Control and formatting characters: a line break in a name would look like the next name. */
const unprintable = /[\p{C}\p{Zl}\p{Zp}]/u;

export interface Listing {
  /** Relative to the workspace, with forward slashes; those nearest the top first. */
  readonly names: readonly string[];
  /** Whether the workspace holds more than is listed. */
  readonly cut: boolean;
}

/** Lists the workspace's regular files, folder by folder from the top, up to the limits. */
export async function listFiles(root: string): Promise<Listing> {
  const names: string[] = [];
  const folders = [''];
  let bytes = 0;
  let seen = 0;
  // Grows while it is read: a folder's own folders come after all those of its level.
  for (const folder of folders) {
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      seen += 1;
      if (seen > maxSeenEntries) {
        return { names, cut: true };
      }
      if (unprintable.test(entry.name)) {
        continue;
      }
      const name = `${folder}${entry.name}`;
      // Both are false for a link, whatever it leads to.
      if (entry.isDirectory() && !skippedFolders.has(entry.name.toLowerCase())) {
        folders.push(`${name}/`);
      } else if (entry.isFile() && entry.name.toLowerCase() !== '.git') {
        bytes += Buffer.byteLength(name) + 1;
        if (names.length === maxListedNames || bytes > maxListedBytes) {
          return { names, cut: true };
        }
        names.push(name);
      }
    }
  }
  return { names, cut: false };
}

/** Whether the workspace has anything by this name, a link that leads nowhere included. */
export async function nameExists(root: string, name: string): Promise<boolean> {
  try {
    await lstat(join(root, name));
    return true;
  } catch {
    return false;
  }
}
