// Makes the key the server signs runs' capability tokens with (ADR 0011), as the value of
// CREWBOARD_CAPABILITY_PRIVATE_KEY. Without an argument it prints a new key. With a path it
// writes one there, readable only by its own user, unless the file already exists: the Compose
// stack runs that on every start, and only the first one makes a key.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { link, rm, writeFile } from 'node:fs/promises';

/** A new Ed25519 private key: PKCS #8 DER, in base64, on one line. */
export function newCapabilityKey(): string {
  return generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'der' })
    .toString('base64');
}

/** Writes a new key to `path` unless it exists. A crash never leaves part of a key there. */
export async function ensureCapabilityKey(path: string): Promise<'created' | 'kept'> {
  const scratch = `${path}.${randomUUID()}.tmp`;
  await writeFile(scratch, newCapabilityKey(), { flag: 'wx', mode: 0o600 });
  try {
    // Unlike a rename, a link never replaces a key that is already there.
    await link(scratch, path);
    return 'created';
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      return 'kept';
    }
    throw error;
  } finally {
    await rm(scratch, { force: true });
  }
}

if (import.meta.main) {
  const [path, ...rest] = process.argv.slice(2);
  if (rest.length > 0) {
    process.stderr.write('Usage: node src/capability-key-cli.ts [output path]\n');
    process.exitCode = 2;
  } else if (path === undefined) {
    process.stdout.write(`${newCapabilityKey()}\n`);
  } else {
    process.stdout.write(`capability key: ${await ensureCapabilityKey(path)}\n`);
  }
}
