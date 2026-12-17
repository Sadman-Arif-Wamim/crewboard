import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveBundle } from './bundle-download.ts';

let folder: string;
let path: string;
const signal = new AbortController().signal;

/** A body that sends `chunks`, then fails if `failure` is given. */
function aBody(chunks: readonly string[], failure?: Error): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (failure === undefined) {
        controller.close();
      } else {
        controller.error(failure);
      }
    },
  });
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-bundle-download-test-'));
  path = join(folder, 'downloads', 'job.bundle');
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe('saveBundle', () => {
  it('saves a bundle within the cap', async () => {
    expect(
      await saveBundle(aBody(['example ', 'bundle']), 14, { path, maxBytes: 14, signal }),
    ).toEqual({
      kind: 'saved',
    });
    expect(await readFile(path, 'utf8')).toBe('example bundle');
  });

  it('refuses a bundle whose Content-Length is over the cap, writing nothing', async () => {
    expect(await saveBundle(aBody(['example bundle']), 14, { path, maxBytes: 13, signal })).toEqual(
      {
        kind: 'too-large',
      },
    );
    expect(await readdir(folder)).toEqual([]);
  });

  it('cuts off a bundle that grows past the cap, without a Content-Length, and removes it', async () => {
    expect(
      await saveBundle(aBody(['example ', 'bundle']), undefined, { path, maxBytes: 10, signal }),
    ).toEqual({ kind: 'too-large' });
    expect(await readdir(join(folder, 'downloads'))).toEqual([]);
  });

  it('removes what it wrote when the download fails or is stopped', async () => {
    await expect(
      saveBundle(aBody(['example '], new Error('connection reset')), undefined, {
        path,
        maxBytes: 100,
        signal,
      }),
    ).rejects.toThrow('connection reset');
    expect(await readdir(join(folder, 'downloads'))).toEqual([]);

    const stopping = new AbortController();
    stopping.abort();
    await expect(
      saveBundle(aBody(['example bundle']), undefined, {
        path,
        maxBytes: 100,
        signal: stopping.signal,
      }),
    ).rejects.toThrow();
    expect(await readdir(join(folder, 'downloads'))).toEqual([]);
  });
});
