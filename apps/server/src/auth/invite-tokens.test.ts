import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashInviteToken, readInviteTokenHash } from './invite-tokens.ts';

const bytes = new Uint8Array(32).fill(7);
const token = Buffer.from(bytes).toString('base64url');
const hash = createHash('sha256').update(bytes).digest();

describe('invite tokens', () => {
  it('are known by the SHA-256 hash of their bytes', () => {
    expect(hashInviteToken(token)).toEqual(new Uint8Array(hash));
    expect(readInviteTokenHash(hash.toString('base64url'))).toEqual(new Uint8Array(hash));
  });

  it('are not known by the hash sent in the token’s place', () => {
    expect(hashInviteToken(hash.toString('base64url'))).not.toEqual(new Uint8Array(hash));
  });

  it.each(['', 'example', token.slice(1), `${token}A`, `${token}=`, `${token.slice(1)}+`])(
    'are not %j',
    (text) => {
      expect(hashInviteToken(text)).toBeUndefined();
      expect(readInviteTokenHash(text)).toBeUndefined();
    },
  );
});
