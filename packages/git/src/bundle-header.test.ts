import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBundleHeader } from './bundle-header.ts';

const one = '1'.repeat(40);
const two = '2'.repeat(40);
let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-header-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function read(content: string, maxBytes?: number) {
  const path = join(folder, 'example.bundle');
  await writeFile(path, content);
  return readBundleHeader(path, maxBytes);
}

describe('readBundleHeader', () => {
  it('lists the refs a bundle carries and the commits it needs', async () => {
    const header = await read(
      `# v2 git bundle\n-${two} An earlier commit\n${one} refs/heads/main\n${one} HEAD\n\nPACK`,
    );

    expect(header).toEqual({
      capabilities: [],
      prerequisites: [two],
      refs: [
        { commit: one, ref: 'refs/heads/main' },
        { commit: one, ref: 'HEAD' },
      ],
    });
  });

  it('lists what a version 3 bundle asks of its reader', async () => {
    const commit = '3'.repeat(64);

    expect(await read(`# v3 git bundle\n@object-format=sha256\n${commit} HEAD\n\n`)).toEqual({
      capabilities: ['object-format=sha256'],
      prerequisites: [],
      refs: [{ commit, ref: 'HEAD' }],
    });
  });

  it('reads a header of any length up to the limit', async () => {
    const refs = Array.from({ length: 3_000 }, (_, at) => `${one} refs/tags/v${String(at)}`);
    const content = `# v2 git bundle\n${refs.join('\n')}\n\nPACK`;

    expect(await read(content)).toBeUndefined();
    expect((await read(content, 1024 * 1024))?.refs).toHaveLength(3_000);
  });

  it.each([
    ['nothing', ''],
    ['another file', 'PK\u0003\u0004 not a bundle\n\n'],
    ['a header that never ends', `# v2 git bundle\n${one} HEAD\n`],
    ['a line that is neither a ref nor a commit', '# v2 git bundle\nexample\n\n'],
  ])('refuses %s', async (_name, content) => {
    expect(await read(content)).toBeUndefined();
  });
});
