// Saves a job's repository bundle to the runner's data folder, refusing one larger than the
// configured cap. The size is checked against Content-Length before anything is written and
// counted while the bundle streams in, so a server that sends more than it said is cut off too.
// A download that fails, for any reason, leaves no file behind.
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type BundleDownload = { readonly kind: 'saved' } | { readonly kind: 'too-large' };

class BundleTooLarge extends Error {
  override readonly name = 'BundleTooLarge';
}

export async function saveBundle(
  body: ReadableStream<Uint8Array>,
  sizeBytes: number | undefined,
  options: { readonly path: string; readonly maxBytes: number; readonly signal: AbortSignal },
): Promise<BundleDownload> {
  if (sizeBytes !== undefined && sizeBytes > options.maxBytes) {
    await body.cancel();
    return { kind: 'too-large' };
  }
  let received = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      callback(received > options.maxBytes ? new BundleTooLarge() : null, chunk);
    },
  });
  await mkdir(dirname(options.path), { recursive: true });
  try {
    await pipeline(Readable.fromWeb(body), counted, createWriteStream(options.path), {
      signal: options.signal,
    });
    return { kind: 'saved' };
  } catch (error) {
    await rm(options.path, { force: true });
    if (error instanceof BundleTooLarge) {
      return { kind: 'too-large' };
    }
    throw error;
  }
}
