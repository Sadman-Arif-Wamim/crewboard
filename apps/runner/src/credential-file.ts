// The runner's credential, kept in its own data folder (ADR 0027). Only the runner's own user may
// read it: the folder is 0700 and the file 0600, written whole or not at all, and one that others
// could read is refused (private-file.ts).
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { err, ok, OrgId, RunnerId, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import {
  hasPosixModes,
  readPrivateFile,
  type PrivateFileOptions,
  type PrivateFileProblem,
} from './private-file.ts';

export const credentialFileName = 'credential.json';

/** What the runner keeps after pairing: which runner it is, for which organization, and its secret. */
export interface StoredCredential {
  readonly orgId: OrgId;
  readonly runnerId: RunnerId;
  /** The credential the server answered, `crewboard_runner_...`. A secret: never log it. */
  readonly credential: string;
}

/** Why the credential file cannot be used. Its contents never appear in a message. */
export type CredentialFileProblem = PrivateFileProblem | { readonly kind: 'malformed' };

const fileSchema = z.strictObject({
  version: z.literal(1),
  org_id: z.string(),
  runner_id: z.string(),
  credential: z.string().startsWith('crewboard_runner_'),
});

export interface CredentialFileOptions extends PrivateFileOptions {
  /** The runner's data folder. */
  readonly dir: string;
}

/** The stored credential; undefined before the runner first pairs. */
export async function readCredential(
  options: CredentialFileOptions,
): Promise<Result<StoredCredential | undefined, CredentialFileProblem>> {
  const read = await readPrivateFile(join(options.dir, credentialFileName), options);
  if (!read.ok) {
    return read;
  }
  if (read.value === undefined) {
    return ok(undefined);
  }
  let json: unknown;
  try {
    json = JSON.parse(read.value);
  } catch {
    return err({ kind: 'malformed' });
  }
  const parsed = fileSchema.safeParse(json);
  const orgId = OrgId.parse(parsed.data?.org_id);
  const runnerId = RunnerId.parse(parsed.data?.runner_id);
  if (!parsed.success || !orgId.ok || !runnerId.ok) {
    return err({ kind: 'malformed' });
  }
  return ok({ orgId: orgId.value, runnerId: runnerId.value, credential: parsed.data.credential });
}

/**
 * Stores the credential: writes a new file only the runner's user can read, flushes it to disk,
 * then renames it over the old one, so a crash leaves the old file or the new one, never half.
 */
export async function writeCredential(
  options: CredentialFileOptions,
  stored: StoredCredential,
): Promise<void> {
  await mkdir(options.dir, { recursive: true, mode: 0o700 });
  if (hasPosixModes(options)) {
    // mkdir leaves an existing folder as it was, and the umask may have widened a new one.
    await chmod(options.dir, 0o700);
  }
  const path = join(options.dir, credentialFileName);
  const temporary = join(options.dir, `.${credentialFileName}.${randomUUID()}`);
  const contents = JSON.stringify({
    version: 1,
    org_id: stored.orgId,
    runner_id: stored.runnerId,
    credential: stored.credential,
  });
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(`${contents}\n`, 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** For the operator, in a log line: what is wrong with the file, and what to do about it. */
export function describeProblem(problem: CredentialFileProblem, dir: string): string {
  const path = join(dir, credentialFileName);
  switch (problem.kind) {
    case 'readable-by-others':
      return `${path} can be read by other users (mode ${problem.mode.toString(8)}). The credential may have leaked: revoke the runner on the Agents page, delete the file and start the runner again to pair it anew.`;
    case 'owned-by-another-user':
      return `${path} belongs to another user. Delete it, or run the runner as the user that owns it.`;
    case 'malformed':
      return `${path} is not a credential this runner wrote. Delete it and start the runner again to pair it anew.`;
  }
}
