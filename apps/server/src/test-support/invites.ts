// Links to an organization, for tests: made as an admin's browser makes them.
import { createHash, randomBytes } from 'node:crypto';

/** A link's token, and the hash the browser sends in its place. */
export function aLinkToken(): { readonly token: string; readonly tokenHash: string } {
  const bytes = randomBytes(32);
  return {
    token: bytes.toString('base64url'),
    tokenHash: createHash('sha256').update(bytes).digest('base64url'),
  };
}

/** Every way `token` could have been written down. */
export function spellingsOf(token: string): readonly string[] {
  const bytes = Buffer.from(token, 'base64url');
  return [
    token,
    bytes.toString('hex'),
    bytes.toString('hex').toUpperCase(),
    bytes.toString('base64'),
    // The token's characters, in a column of bytes that is shown as text.
    Buffer.from(token).toString('hex'),
    // A buffer or typed array turned into JSON.
    [...bytes].join(','),
    [...bytes].map((byte, index) => `"${String(index)}":${String(byte)}`).join(','),
  ];
}
