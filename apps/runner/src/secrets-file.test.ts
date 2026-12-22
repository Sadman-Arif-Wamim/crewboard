import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseSecrets, readSecretsFile } from './secrets-file.ts';

/** Stands for a secret: no message may repeat it. */
const value = 'example_client_secret';

describe('parseSecrets', () => {
  it('reads names and values', () => {
    const parsed = parseSecrets(JSON.stringify({ EXAMPLE_KEY: value }), { EXAMPLE_KEY: '' });
    expect(parsed.ok ? [...parsed.value] : parsed.error).toEqual([['EXAMPLE_KEY', value]]);
  });

  it.each([
    ['text that is not JSON', `{"EXAMPLE_KEY": ${value}`, 'not valid JSON'],
    ['a list', JSON.stringify([value]), 'must be a JSON object'],
    ['a value that is not text', JSON.stringify({ [value]: 7 }), 'must be a JSON object'],
    ['a name that is not one', JSON.stringify({ [`${value}-x`]: value }), 'Entry 1: its name'],
    ['the runner’s own variable', JSON.stringify({ CREWBOARD_X: value }), 'Entry 1 is the runner'],
    ['a value of 7 characters', JSON.stringify({ A: value, B: '1234567' }), 'Entry 2: its value'],
    ['a value padded with spaces', JSON.stringify({ A: '  1234567 ' }), 'Entry 1: its value'],
    ['a name and value swapped', JSON.stringify({ [value]: 'A_KEY' }), 'Entry 1: its value'],
    ['a name set twice', JSON.stringify({ SET_KEY: value }), 'SET_KEY is also set'],
  ])('refuses %s, saying where and never what', (_what, text, where) => {
    const parsed = parseSecrets(text, { SET_KEY: 'example-other-value' });
    const message = parsed.ok ? '' : parsed.error.message;
    expect(message).toContain(where);
    expect(message).not.toContain(value);
    expect(message).not.toContain('example-other-value');
  });

  it('takes a value of 8 characters', () => {
    expect(parseSecrets('{"A":"12345678"}', {}).ok).toBe(true);
  });
});

describe('readSecretsFile', () => {
  let folder: string;
  let path: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'crewboard-secrets-'));
    path = join(folder, 'engine-keys.json');
    await writeFile(path, JSON.stringify({ EXAMPLE_KEY: value }), { mode: 0o600 });
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it('has no secrets without a file, and refuses one that is missing', async () => {
    expect(await readSecretsFile(undefined, {})).toEqual({ ok: true, value: new Map() });
    expect(await readSecretsFile(join(folder, 'missing.json'), {})).toMatchObject({
      ok: false,
      error: { message: 'There is no such file.' },
    });
    expect((await readSecretsFile(folder, {})).ok).toBe(false);
  });

  it('reads a file that only its user can read', async () => {
    const read = await readSecretsFile(path, {});
    expect(read.ok ? read.value.get('EXAMPLE_KEY') : read.error).toBe(value);
  });

  it('refuses a file that others can read, or that another user owns, saying what to do', async () => {
    if (process.platform === 'win32') {
      // Windows shows every file as readable by all, which is what this checks for elsewhere.
      const read = await readSecretsFile(path, {}, { posix: true, uid: 0 });
      expect(read.ok ? '' : read.error.message).toContain('chmod 600');
      return;
    }
    expect((await readSecretsFile(path, {}, { uid: 999_999 })).ok).toBe(false);
    for (const mode of [0o640, 0o604, 0o644]) {
      await chmod(path, mode);
      const read = await readSecretsFile(path, {});
      const message = read.ok ? '' : read.error.message;
      expect(message).toContain(`mode ${mode.toString(8)}`);
      expect(message).toContain('chmod 600');
      expect(message).not.toContain(value);
    }
  });
});
