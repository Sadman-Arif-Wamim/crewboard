// A picture of a project's folders, small enough for an agent's prompt (ADR 0055). It is drawn while
// the files are listed, and never holds more than a few folders of each one still being read: a
// repository of a few kilobytes can list hundreds of thousands. A folder's name is untrusted text.
import { utf8Bytes } from '../stage-job/utf8.ts';

/** The most folders a tree shows, and the most bytes they may take as JSON. */
export const maxTreeFolders = 200;
export const maxTreeBytes = 8 * 1024;
/** The most subfolders of one folder that a tree can show: its largest. */
export const maxShownSubfolders = 50;
/** Files deeper than this count in the last folder above. */
export const maxTreeDepth = 12;
const maxNameBytes = 255;

/**
 * Control, formatting and hidden characters, and what bytes that are not UTF-8 are read as. The two
 * selectors that emoji are written with are not hidden.
 */
const unusual = /[\p{C}\p{Zl}\p{Zp}\uFFFD]|(?!\ufe0e|\ufe0f)\p{Default_Ignorable_Code_Point}/u;

export interface ShownFolder {
  /** From the project's top, with forward slashes and without one at its end. */
  readonly path: string;
  /** The files in it, those of its subfolders included. */
  readonly files: number;
  /** How many of its subfolders the tree does not show. */
  readonly hidden: number;
}

export interface FolderTree {
  readonly files: number;
  /** Each folder comes before its subfolders. */
  readonly folders: readonly ShownFolder[];
  /** How many top-level folders are not shown. */
  readonly hidden: number;
  /** How many folders have a name that is not repeated here, such as one with a line break. */
  readonly unnamed: number;
}

export interface FolderTreeDrawer {
  /** Counts a file. Files must come folder by folder, as git lists them. */
  add(path: string): void;
  /** The tree of all files so far. Nothing may be added after it. */
  finish(): FolderTree;
}

interface Folder {
  name: string;
  files: number;
  /** The largest first, at most `maxShownSubfolders`. */
  subfolders: Folder[];
  hidden: number;
  /** Itself and every folder kept below it. */
  size: number;
}

const folderNamed = (name: string): Folder => ({
  ...{ name, files: 0, subfolders: [], hidden: 0, size: 1 },
});

/** The larger first; of two as large, by name. */
function bySize(a: Folder, b: Folder): number {
  return b.files - a.files || (a.name < b.name ? -1 : 1);
}

const jsonBytes = (folder: ShownFolder) => utf8Bytes(JSON.stringify(folder)) + 1;

/**
 * Chooses which folders below `top` to show, level by level. On each level the parents take turns,
 * each giving its largest folder left, so one with thousands of folders leaves room for the others.
 */
function choose(
  top: Folder,
  most: { readonly folders: number; readonly bytes: number },
): ReadonlyMap<Folder, string> {
  const chosen = new Map<Folder, string>();
  let bytes = 0;
  let parents = [{ folder: top, prefix: '' }];
  while (parents.length > 0) {
    const next: typeof parents = [];
    for (let turn = 0; turn < maxShownSubfolders; turn += 1) {
      for (const { folder, prefix } of parents) {
        const candidate = folder.subfolders[turn];
        if (candidate === undefined) {
          continue;
        }
        const path = `${prefix}${candidate.name}`;
        // As if all of its subfolders were hidden, which is the most it can take.
        const hidden = candidate.hidden + candidate.subfolders.length;
        const size = jsonBytes({ path, files: candidate.files, hidden });
        if (chosen.size === most.folders) {
          return chosen;
        }
        // One long name is passed over; there may be room for the next.
        if (bytes + size <= most.bytes) {
          bytes += size;
          chosen.set(candidate, path);
          next.push({ folder: candidate, prefix: `${path}/` });
        }
      }
    }
    parents = next;
  }
  return chosen;
}

/** Forgets the folders below `folder` that no tree would show. */
function trim(folder: Folder): void {
  const kept = choose(folder, { folders: maxTreeFolders, bytes: Infinity });
  const cut = (at: Folder): void => {
    const subfolders = at.subfolders.filter((subfolder) => kept.has(subfolder));
    at.hidden += at.subfolders.length - subfolders.length;
    at.subfolders = subfolders;
    subfolders.forEach(cut);
    at.size = subfolders.reduce((sum, { size }) => sum + size, 1);
  };
  cut(folder);
}

/** Adds a folder that is complete to its parent, which keeps only its largest ones. */
function close(folder: Folder, parent: Folder): void {
  parent.files += folder.files;
  const [only] = folder.subfolders;
  // Folders with nothing in them but one more, such as src/main/java, are shown as one.
  if (only !== undefined && folder.size === only.size + 1 && folder.hidden === 0) {
    if (only.files === folder.files) {
      only.name = `${folder.name}/${only.name}`;
      insert(only, parent);
      return;
    }
  }
  if (folder.size > maxTreeFolders) {
    trim(folder);
  }
  insert(folder, parent);
}

function insert(folder: Folder, parent: Folder): void {
  const { subfolders } = parent;
  const smallest = subfolders.at(-1);
  if (subfolders.length === maxShownSubfolders && smallest !== undefined) {
    parent.hidden += 1;
    if (bySize(folder, smallest) > 0) {
      return;
    }
    subfolders.pop();
    parent.size -= smallest.size;
  }
  const at = subfolders.findIndex((other) => bySize(folder, other) < 0);
  subfolders.splice(at === -1 ? subfolders.length : at, 0, folder);
  parent.size += folder.size;
}

export function folderTreeDrawer(): FolderTreeDrawer {
  const top = folderNamed('');
  /** The folders from the top to the one being read. */
  const open: Folder[] = [top];
  /** The folder of the last file, as its path has it. */
  let last = '';
  let lastUnnamed: string | undefined;
  let unnamed = 0;

  const closeBelow = (depth: number) => {
    while (open.length - 1 > depth) {
      const folder = open.pop();
      const parent = open.at(-1);
      if (folder !== undefined && parent !== undefined) {
        close(folder, parent);
      }
    }
  };

  const moveTo = (path: string) => {
    last = path;
    const names = path === '' ? [] : path.split('/', maxTreeDepth);
    let depth = 0;
    while (depth < names.length && open[depth + 1]?.name === names[depth]) {
      depth += 1;
    }
    closeBelow(depth);
    for (const name of names.slice(depth)) {
      if (unusual.test(name) || utf8Bytes(name) > maxNameBytes) {
        const whole = names.slice(0, open.length).join('/');
        if (whole !== lastUnnamed) {
          lastUnnamed = whole;
          unnamed += 1;
        }
        return;
      }
      open.push(folderNamed(name));
    }
  };

  return {
    add: (path) => {
      const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')));
      if (folder !== last) {
        moveTo(folder);
      }
      const current = open.at(-1);
      if (current !== undefined) {
        current.files += 1;
      }
    },
    finish: () => {
      closeBelow(0);
      const chosen = choose(top, { folders: maxTreeFolders, bytes: maxTreeBytes });
      const hiddenIn = ({ hidden, subfolders }: Folder) =>
        hidden + subfolders.filter((subfolder) => !chosen.has(subfolder)).length;
      const folders = [...chosen].map(([folder, path]) => ({
        ...{ path, files: folder.files, hidden: hiddenIn(folder) },
      }));
      // With the slash, a folder's subfolders follow it before any other folder does.
      folders.sort((a, b) => (`${a.path}/` < `${b.path}/` ? -1 : 1));
      return { files: top.files, folders, hidden: hiddenIn(top), unnamed };
    },
  };
}
