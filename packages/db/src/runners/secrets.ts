import { createHash, timingSafeEqual } from 'node:crypto';
import type { PairingCodes } from '@crewboard/app';
import { normalizePairingCode } from '@crewboard/domain';

// Both hashes are Buffers, which the Postgres driver sends as bytea, like the session hashes.

/** The SHA-256 hash a runner's secret is stored as: never the secret itself (ADR 0026). */
export function secretHash(secret: Uint8Array): Uint8Array {
  return createHash('sha256').update(secret).digest();
}

/** The hash of a pairing code, after the same normalizing a typed code gets. */
export function pairingCodeHash(code: string): Uint8Array {
  return createHash('sha256').update(normalizePairingCode(code), 'utf8').digest();
}

/**
 * Compares a typed code with a stored one by their hashes, in constant time, so how long a
 * wrong code takes to refuse says nothing about how close it was.
 */
export const pairingCodes: PairingCodes = {
  matches: (typedCode, codeHash) => {
    const typed = pairingCodeHash(typedCode);
    return typed.length === codeHash.length && timingSafeEqual(typed, codeHash);
  },
};
