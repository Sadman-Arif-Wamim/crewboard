// Splits what git prints with -z into its entries while it prints it (ADR 0051). A repository of a few
// hundred bytes can list millions of files, so nothing is kept but the start of an entry that a chunk
// cuts in two, and of any entry no more than `mostBytes`.
const nul = 0;

export interface EntryReader {
  /** Reads the next chunk, and hands over each entry that ends in it. */
  read(chunk: Buffer): void;
}

export function nulEntries(mostBytes: number, onEntry: (entry: Buffer) => void): EntryReader {
  let started = Buffer.alloc(0);
  return {
    read: (chunk) => {
      let from = 0;
      for (let end = chunk.indexOf(nul); end !== -1; end = chunk.indexOf(nul, from)) {
        const rest = chunk.subarray(from, Math.min(end, from + mostBytes));
        onEntry(
          started.length === 0 ? rest : Buffer.concat([started, rest]).subarray(0, mostBytes),
        );
        started = Buffer.alloc(0);
        from = end + 1;
      }
      if (started.length < mostBytes && from < chunk.length) {
        started = Buffer.concat([started, chunk.subarray(from, from + mostBytes)]);
      }
    },
  };
}
