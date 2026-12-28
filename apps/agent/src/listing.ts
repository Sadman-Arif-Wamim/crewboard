// The names of the workspace's files. ACP can read and write a file but not list a folder, so this
// is the one place where the agent looks at the disk itself (ADR 0047): names only, and never
// through a link. What a file holds is read over ACP, where the runner decides.
import { lstat, readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';

/** The most names the model is shown, and the most bytes they may take together. */
export const maxListedNames = 400;
export const maxListedBytes = 12 * 1024;
/** How many entries are looked at in all, however few of them can be listed. */
const maxSeenEntries = 20_000;
/** The most folders at the top that are named although the project's summary does not have them. */
const maxNewFolders = 50;

const skippedNames = new Set(['.git', 'node_modules']);
/**
 * Control, formatting and hidden characters: a line break in a name would look like the next name,
 * and a hidden one is read by a model and by no person (ADR 0055). Emoji keep their two selectors.
 */
const unprintable = /[\p{C}\p{Zl}\p{Zp}]|(?!\ufe0e|\ufe0f)\p{Default_Ignorable_Code_Point}/u;

export interface Listing {
  /** Relative to the workspace, with forward slashes; those nearest the top first. */
  readonly names: readonly string[];
  /** Whether the workspace holds more than is listed. */
  readonly cut: boolean;
}

interface Room {
  readonly names: number;
  readonly bytes: number;
}
const wholeRoom: Room = { names: maxListedNames, bytes: maxListedBytes };

/** A folder's entries; none if it cannot be read. `folder` ends with a slash, or is the top. */
async function entriesOf(root: string, folder: string) {
  const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
  return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** Gives a folder's regular files one by one, and then whether it looked at all there are. */
type Walk = AsyncGenerator<string, boolean>;

/** Walks from `start` down, folder by folder, or through `start` alone. */
async function* walk(root: string, start: string, entries: number, isDeep = true): Walk {
  const folders = [start];
  let seen = 0;
  // Grows while it is read: a folder's own folders come after all those of its level.
  for (const folder of folders) {
    for (const entry of await entriesOf(root, folder)) {
      seen += 1;
      if (seen > entries) {
        return false;
      }
      if (unprintable.test(entry.name)) {
        continue;
      }
      const name = `${folder}${entry.name}`;
      const skipped = skippedNames.has(entry.name.toLowerCase());
      // Both are false for a link, whatever it leads to.
      if (entry.isDirectory() && !skipped && isDeep) {
        folders.push(`${name}/`);
      } else if (entry.isFile() && entry.name.toLowerCase() !== '.git') {
        yield name;
      }
    }
  }
  return true;
}

/**
 * Lists what the walks give, up to the limits. They take turns, so each gets an equal share, and
 * what one does not need goes to the others. A file that two of them come to is listed once.
 */
async function takeTurns(walks: readonly Walk[], room: Room): Promise<Listing> {
  const all = walks.map((files) => ({ files, names: [] as string[] }));
  const listing = (cut: boolean) => ({ names: all.flatMap(({ names }) => names), cut });
  const taken = new Set<string>();
  let bytes = 0;
  let cut = false;
  let open = all;
  while (open.length > 0) {
    for (const turn of open) {
      let next = await turn.files.next();
      while (next.done !== true && taken.has(next.value)) {
        next = await turn.files.next();
      }
      if (next.done === true) {
        cut ||= !next.value;
        open = open.filter((other) => other !== turn);
        continue;
      }
      bytes += Buffer.byteLength(next.value) + 1;
      if (taken.size === room.names || bytes > room.bytes) {
        return listing(true);
      }
      taken.add(next.value);
      turn.names.push(next.value);
    }
  }
  return listing(cut);
}

/** Lists the workspace's regular files, folder by folder from the top, up to the limits. */
export function listFiles(root: string, entries = maxSeenEntries): Promise<Listing> {
  return takeTurns([walk(root, '', entries)], wholeRoom);
}

/** What is at `path` below the root, if no part of the way there is a link or is skipped. */
async function insideAt(root: string, path: string) {
  let at = root;
  let found: Awaited<ReturnType<typeof lstat>> | undefined;
  for (const part of path.split('/')) {
    const isPlain =
      !['', '.', '..'].includes(part) &&
      !part.includes(sep) &&
      !skippedNames.has(part.toLowerCase()) &&
      !unprintable.test(part);
    if (!isPlain || found?.isDirectory() === false) {
      return undefined;
    }
    at = join(at, part);
    // Of the link itself, which is neither a folder nor a file.
    found = await lstat(at).catch(() => undefined);
    if (found === undefined) {
      return undefined;
    }
  }
  return found;
}

/** Whether `name` is a regular file of the workspace's own, with no link on the way to it. */
export async function isFileInside(root: string, name: string): Promise<boolean> {
  return (await insideAt(root, name))?.isFile() === true;
}

/** Those of `folders`, each with a slash at its end, that are folders of the workspace's own. */
async function foldersInside(root: string, folders: Iterable<string>): Promise<readonly string[]> {
  const inside: string[] = [];
  for (const folder of new Set(folders)) {
    const found = folder.endsWith('/') ? await insideAt(root, folder.slice(0, -1)) : undefined;
    if (found?.isDirectory() === true) {
      inside.push(folder);
    }
  }
  return inside;
}

/**
 * The folders of `known` that are here, and those at the top that `known` lacks. It comes from the
 * project's summary, which may describe another commit.
 */
export async function foldersHere(
  root: string,
  known: readonly string[],
): Promise<readonly string[]> {
  const here = await foldersInside(root, known);
  const tops = new Set(here.map((folder) => folder.slice(0, folder.indexOf('/') + 1)));
  const others = (await entriesOf(root, ''))
    .filter((entry) => entry.isDirectory())
    .filter(({ name }) => !skippedNames.has(name.toLowerCase()) && !unprintable.test(name))
    .map(({ name }) => `${name}/`)
    .filter((name) => !tops.has(name));
  return [...here, ...others.slice(0, maxNewFolders)];
}

/**
 * Lists the files at the top, which get up to half of the room, and those below `folders`, which
 * share the rest. No other folder is read. Undefined if there is no file below any of them.
 */
export async function listBelow(
  root: string,
  folders: readonly string[],
  mostBytes: number,
  entries = maxSeenEntries,
): Promise<Listing | undefined> {
  const bytes = Math.min(mostBytes, maxListedBytes);
  const inside = await foldersInside(root, folders);
  const top = await takeTurns([walk(root, '', entries, false)], {
    ...{ names: maxListedNames / 2, bytes: bytes / 2 },
  });
  const share = Math.floor(entries / Math.max(1, inside.length));
  const below = await takeTurns(
    inside.map((folder) => walk(root, folder, share)),
    {
      names: maxListedNames - top.names.length,
      bytes: bytes - Buffer.byteLength(top.names.map((name) => `${name}\n`).join('')),
    },
  );
  return below.names.length === 0
    ? undefined
    : { names: [...top.names, ...below.names], cut: top.cut || below.cut };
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
