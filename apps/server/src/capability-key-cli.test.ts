import { createPrivateKey } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureCapabilityKey, newCapabilityKey } from './capability-key-cli.ts';

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-capability-key-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe('the capability key generator', () => {
  it('makes a new Ed25519 private key each time, on one line', () => {
    const key = newCapabilityKey();
    expect(key).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(newCapabilityKey()).not.toBe(key);
    expect(
      createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs8' })
        .asymmetricKeyType,
    ).toBe('ed25519');
  });

  it('writes the key once, keeping it on later runs and leaving nothing else behind', async () => {
    const path = join(folder, 'capability-key');
    expect(await ensureCapabilityKey(path)).toBe('created');
    const key = await readFile(path, 'utf8');
    expect(await ensureCapabilityKey(path)).toBe('kept');
    expect(await readFile(path, 'utf8')).toBe(key);
    expect(await readdir(folder)).toEqual(['capability-key']);
  });

  it.skipIf(process.platform === 'win32')('lets only its own user read the file', async () => {
    const path = join(folder, 'capability-key');
    await ensureCapabilityKey(path);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('rejects when the folder does not exist', async () => {
    await expect(ensureCapabilityKey(join(folder, 'missing', 'key'))).rejects.toThrow('ENOENT');
  });
});
