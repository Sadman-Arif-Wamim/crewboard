import { describe, expect, it } from 'vitest';
import { passkeyFailureMessage, type PasskeyFailure } from './passkeys.ts';

describe('passkeyFailureMessage', () => {
  const failures: readonly PasskeyFailure[] = [
    'unsupported',
    'cancelled',
    'sign-in-failed',
    'already-registered',
    'expired',
    'too-many-attempts',
    'invalid-name',
    'invite-ended',
    'invite-ended-late',
  ];

  it('explains every failure in its own words', () => {
    const messages = failures.map(passkeyFailureMessage);
    expect(new Set(messages).size).toBe(failures.length);
    expect(messages.every((message) => message.endsWith('.'))).toBe(true);
  });

  it('points someone whose passkey is already registered to signing in', () => {
    expect(passkeyFailureMessage('already-registered')).toMatch(/Sign in/);
  });
});
