import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrgId, RunnerId } from '@crewboard/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  credentialFileName,
  describeProblem,
  readCredential,
  writeCredential,
  type StoredCredential,
} from './credential-file.ts';

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const stored: StoredCredential = {
  orgId: parsed(OrgId.parse('01936d8a-0000-7000-8000-000000000001')),
  runnerId: parsed(RunnerId.parse('01936d8a-0000-7000-8000-000000000002')),
  credential: 'crewboard_runner_example-credential-not-a-real-secret-xxxxxxxx',
};

const posix = process.platform !== 'win32';
let dir: string;

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), 'crewboard-runner-')), 'data');
});

afterEach(async () => {
  await rm(join(dir, '..'), { recursive: true, force: true });
});

describe('the credential file', () => {
  it('is missing before the runner first pairs', async () => {
    expect(await readCredential({ dir })).toEqual({ ok: true, value: undefined });
  });

  it('reads back what was written, leaving no temporary file behind', async () => {
    await writeCredential({ dir }, stored);
    expect(await readCredential({ dir })).toEqual({ ok: true, value: stored });
    expect(await readdir(dir)).toEqual([credentialFileName]);
  });

  it('replaces an earlier credential whole', async () => {
    await writeCredential({ dir }, { ...stored, credential: 'crewboard_runner_old' });
    await writeCredential({ dir }, stored);
    expect(await readCredential({ dir })).toEqual({ ok: true, value: stored });
  });

  it('refuses a file it did not write', async () => {
    await writeCredential({ dir }, stored);
    await writeFile(join(dir, credentialFileName), '{"credential":"x"}');
    if (posix) {
      await chmod(join(dir, credentialFileName), 0o600);
    }
    expect(await readCredential({ dir })).toEqual({ ok: false, error: { kind: 'malformed' } });
  });

  it.skipIf(!posix)('is readable by its own user only, in a folder only it can open', async () => {
    await writeCredential({ dir }, stored);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, credentialFileName))).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!posix)(
    'is refused once others can read it, or when another user owns it',
    async () => {
      await writeCredential({ dir }, stored);
      await chmod(join(dir, credentialFileName), 0o644);
      expect(await readCredential({ dir })).toEqual({
        ok: false,
        error: { kind: 'readable-by-others', mode: 0o644 },
      });
      await chmod(join(dir, credentialFileName), 0o600);
      expect(await readCredential({ dir, uid: 999_999 })).toEqual({
        ok: false,
        error: { kind: 'owned-by-another-user' },
      });
    },
  );

  it('never puts the secret in a problem’s description', async () => {
    await writeCredential({ dir }, stored);
    const contents = await readFile(join(dir, credentialFileName), 'utf8');
    expect(contents).toContain(stored.credential);
    for (const problem of [
      { kind: 'readable-by-others', mode: 0o644 },
      { kind: 'owned-by-another-user' },
      { kind: 'malformed' },
    ] as const) {
      expect(describeProblem(problem, dir)).not.toContain(stored.credential);
    }
    expect(describeProblem({ kind: 'readable-by-others', mode: 0o644 }, dir)).toContain('644');
  });
});
