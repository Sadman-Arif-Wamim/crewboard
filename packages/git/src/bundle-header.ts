// The header of a git bundle: text that says which refs the bundle carries and which commits it needs
// but does not hold. It is read without git, before git is given an upload.
import { open } from 'node:fs/promises';

/** What a bundle's header lists. */
export interface BundleHeader {
  /** What a version 3 bundle asks of its reader, such as `object-format=sha256`. */
  readonly capabilities: readonly string[];
  /** Commits the reader must have already. */
  readonly prerequisites: readonly string[];
  readonly refs: readonly { readonly commit: string; readonly ref: string }[];
}

/** The most a header may take by default before its pack starts: room for about 1,000 refs. */
const defaultMaxHeaderBytes = 64 * 1024;

/** The most the header of a whole repository may take: a line for each of about 100,000 refs. */
export const maxImportHeaderBytes = 8 * 1024 * 1024;

const chunkBytes = 64 * 1024;

/** The header's text, or undefined if the file has no end of a header within `maxBytes`. */
async function headerText(path: string, maxBytes: number): Promise<string | undefined> {
  const file = await open(path, 'r');
  try {
    let read = Buffer.alloc(0);
    while (read.length < maxBytes) {
      const chunk = Buffer.alloc(Math.min(chunkBytes, maxBytes - read.length));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, read.length);
      if (bytesRead === 0) {
        return undefined;
      }
      // The empty line that ends the header may lie across two chunks.
      const from = Math.max(0, read.length - 1);
      read = Buffer.concat([read, chunk.subarray(0, bytesRead)]);
      const end = read.indexOf('\n\n', from);
      if (end !== -1) {
        return read.subarray(0, end).toString('utf8');
      }
    }
    return undefined;
  } finally {
    await file.close();
  }
}

/** Reads a bundle's header, or undefined if the file does not start with one. */
export async function readBundleHeader(
  path: string,
  maxBytes = defaultMaxHeaderBytes,
): Promise<BundleHeader | undefined> {
  const text = await headerText(path, maxBytes);
  const [signature, ...lines] = text?.split('\n') ?? [];
  if (signature !== '# v2 git bundle' && signature !== '# v3 git bundle') {
    return undefined;
  }
  const capabilities: string[] = [];
  const prerequisites: string[] = [];
  const refs: { commit: string; ref: string }[] = [];
  for (const line of lines) {
    if (line.startsWith('@')) {
      capabilities.push(line.slice(1));
      continue;
    }
    const prerequisite = /^-([0-9a-f]{40}|[0-9a-f]{64})(?: .*)?$/.exec(line);
    const carried = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/.exec(line);
    if (prerequisite?.[1] !== undefined) {
      prerequisites.push(prerequisite[1]);
    } else if (carried?.[1] !== undefined && carried[2] !== undefined) {
      refs.push({ commit: carried[1], ref: carried[2] });
    } else {
      return undefined;
    }
  }
  return { capabilities, prerequisites, refs };
}
