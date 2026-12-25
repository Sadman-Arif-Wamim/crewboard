// Counts what `git ls-tree -r -t -l -z` lists while git prints it. A repository of a few hundred bytes
// can list millions of files (ADR 0051), so nothing of the listing is kept but the counts and the
// start of an entry that a chunk cuts in two.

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

const nul = 0;

/** `<mode> <type> <object> <size>\t<path>`: a size is padded with spaces, and `-` for all but files. */
const entryPattern = /^\d+ (\w+) [0-9a-f]+ +(\d+|-)\t/;

/** Longer than any entry's text before its path, which is all that is read of it. */
const readEntryBytes = 128;

export function treeMeter(): TreeMeter {
  let files = 0;
  let folders = 0;
  let bytes = 0;
  /** The start of the entry the last chunk ended in, cut to what is read of an entry. */
  let started = Buffer.alloc(0);

  const count = (entry: Buffer) => {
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
  };

  return {
    read: (chunk) => {
      let from = 0;
      for (let end = chunk.indexOf(nul); end !== -1; end = chunk.indexOf(nul, from)) {
        const rest = chunk.subarray(from, Math.min(end, from + readEntryBytes));
        count(started.length === 0 ? rest : Buffer.concat([started, rest]));
        started = Buffer.alloc(0);
        from = end + 1;
      }
      if (started.length < readEntryBytes && from < chunk.length) {
        started = Buffer.concat([started, chunk.subarray(from, from + readEntryBytes)]);
      }
      return { files, folders, bytes };
    },
  };
}
