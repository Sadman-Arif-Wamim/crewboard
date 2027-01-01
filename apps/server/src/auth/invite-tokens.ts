import { createHash } from 'node:crypto';
import { parseInviteTokenHash, type InviteTokenHash } from '@crewboard/domain';

/** 32 bytes in base64url without padding: a link's token, or the hash of one. */
const base64url32Bytes = /^[A-Za-z0-9_-]{43}$/;

function bytesOf(text: string): Uint8Array | undefined {
  return base64url32Bytes.test(text) ? new Uint8Array(Buffer.from(text, 'base64url')) : undefined;
}

/**
 * The hash of a link's token. The token goes no further than here: everything behind a route knows
 * its hash only. Undefined for what cannot be a token.
 */
export function hashInviteToken(token: string): InviteTokenHash | undefined {
  const bytes = bytesOf(token);
  return bytes === undefined
    ? undefined
    : parseInviteTokenHash(new Uint8Array(createHash('sha256').update(bytes).digest()));
}

/** The hash an admin's browser sends for a token it made. Undefined if it is not one. */
export function readInviteTokenHash(hash: string): InviteTokenHash | undefined {
  const bytes = bytesOf(hash);
  return bytes === undefined ? undefined : parseInviteTokenHash(bytes);
}
