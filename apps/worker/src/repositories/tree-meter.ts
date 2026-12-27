// Counts what `git ls-tree -r -t -l -z` lists while git prints it. A repository of a few hundred bytes
// can list millions of files (ADR 0051), so nothing of the listing is kept but the counts.
import { nulEntries } from './nul-entries.ts';

export interface TreeTotals {
  readonly files: number;
  readonly folders: number;
  /** The size of every file together, checked out. */
  readonly bytes: number;
}

export interface TreeMeter {
  /** Reads the next chunk, and returns the totals so far. */
  read(chunk: Buffer): TreeTotals;
}

/** `<mode> <type> <object> <size>\t<path>`: a size is padded with spaces, and `-` for all but files. */
const entryPattern = /^\d+ (\w+) [0-9a-f]+ +(\d+|-)\t/;

/** Longer than any entry's text before its path, which is all that is read of it. */
const readEntryBytes = 128;

export function treeMeter(): TreeMeter {
  let files = 0;
  let folders = 0;
  let bytes = 0;

  const entries = nulEntries(readEntryBytes, (entry) => {
    const [, type, size] = entryPattern.exec(entry.toString('latin1')) ?? [];
    if (type === undefined || size === undefined) {
      throw new Error('git ls-tree printed an entry that does not parse.');
    }
    if (type === 'tree') {
      folders += 1;
      return;
    }
    // A submodule is listed as a commit: one entry, without a size.
    files += 1;
    bytes += size === '-' ? 0 : Number(size);
  });

  return {
    read: (chunk) => {
      entries.read(chunk);
      return { files, folders, bytes };
    },
  };
}
