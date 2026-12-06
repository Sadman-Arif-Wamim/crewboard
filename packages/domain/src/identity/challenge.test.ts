import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  acceptChallenge,
  challengeLength,
  challengeLifetimeMs,
  issueChallenge,
  type Ceremony,
  type ExpectedCeremony,
} from './challenge.ts';
import { aDisplayName, aUserId } from './test-support.ts';

function someDeps() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(1);
  return { clock, ids: createSeededIdGenerator(clock, random), random };
}

describe('issueChallenge', () => {
  it('issues 32 random bytes that expire five minutes from now', () => {
    const deps = someDeps();
    const challenge = issueChallenge(deps, { kind: 'sign-in' });
    expect(challenge.bytes).toHaveLength(challengeLength);
    expect(challenge.expiresAtEpochMs).toBe(deps.clock.nowEpochMs() + 300_000);
    expect(challenge.ceremony).toEqual({ kind: 'sign-in' });
  });

  it('issues a different challenge every time', () => {
    const deps = someDeps();
    const first = issueChallenge(deps, { kind: 'sign-in' });
    const second = issueChallenge(deps, { kind: 'sign-in' });
    expect(first.id).not.toBe(second.id);
    expect(first.bytes).not.toEqual(second.bytes);
  });

  it('uses every byte of the randomness', () => {
    const bytes = issueChallenge(someDeps(), { kind: 'sign-in' }).bytes;
    expect(bytes.slice(0, 4)).not.toEqual(new Uint8Array(4));
    expect(bytes.slice(28)).not.toEqual(new Uint8Array(4));
  });
});

describe('acceptChallenge', () => {
  const deps = someDeps();
  const userId = aUserId(deps);
  const otherUserId = aUserId(deps);
  const signUp: Ceremony = { kind: 'sign-up', userId, displayName: aDisplayName() };

  it('accepts a challenge for its own ceremony before it expires', () => {
    const challenge = issueChallenge(deps, signUp);
    const accepted = acceptChallenge(challenge, { kind: 'sign-up' }, deps.clock.nowEpochMs());
    expect(accepted).toEqual({ ok: true, value: challenge });
  });

  it('accepts a challenge one millisecond before it expires', () => {
    const challenge = issueChallenge(deps, { kind: 'sign-in' });
    const accepted = acceptChallenge(
      challenge,
      { kind: 'sign-in' },
      challenge.expiresAtEpochMs - 1,
    );
    expect(accepted.ok).toBe(true);
  });

  it('refuses a challenge at the moment it expires', () => {
    const challenge = issueChallenge(deps, { kind: 'sign-in' });
    expect(acceptChallenge(challenge, { kind: 'sign-in' }, challenge.expiresAtEpochMs)).toEqual({
      ok: false,
      error: {
        code: 'ChallengeInvalid',
        message: 'The challenge has expired. Start again.',
        reason: 'expired',
      },
    });
  });

  it('refuses a challenge storage did not have, such as one already used', () => {
    expect(acceptChallenge(undefined, { kind: 'sign-in' }, 0)).toEqual({
      ok: false,
      error: {
        code: 'ChallengeInvalid',
        message: 'The challenge is unknown or was already used. Start again.',
        reason: 'unknown',
      },
    });
  });

  const mismatches: readonly (readonly [string, Ceremony, ExpectedCeremony])[] = [
    ['a sign-in challenge sent to sign up', { kind: 'sign-in' }, { kind: 'sign-up' }],
    ['a sign-up challenge sent to sign in', signUp, { kind: 'sign-in' }],
    [
      'a sign-in challenge sent to add a passkey',
      { kind: 'sign-in' },
      { kind: 'add-passkey', userId },
    ],
    [
      'an add-passkey challenge sent to sign in',
      { kind: 'add-passkey', userId },
      { kind: 'sign-in' },
    ],
    ['a sign-up challenge sent to add a passkey', signUp, { kind: 'add-passkey', userId }],
    [
      "another person's add-passkey challenge",
      { kind: 'add-passkey', userId: otherUserId },
      { kind: 'add-passkey', userId },
    ],
  ];

  it.each(mismatches)('refuses %s', (_case, ceremony, expected) => {
    const challenge = issueChallenge(deps, ceremony);
    expect(acceptChallenge(challenge, expected, deps.clock.nowEpochMs())).toEqual({
      ok: false,
      error: {
        code: 'ChallengeInvalid',
        message: 'The challenge was issued for something else. Start again.',
        reason: 'wrong-ceremony',
      },
    });
  });

  it('accepts an add-passkey challenge for the person it was issued to', () => {
    const challenge = issueChallenge(deps, { kind: 'add-passkey', userId });
    const accepted = acceptChallenge(
      challenge,
      { kind: 'add-passkey', userId },
      deps.clock.nowEpochMs(),
    );
    expect(accepted.ok).toBe(true);
  });

  it('accepts exactly the challenges younger than five minutes, whatever their age', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 * challengeLifetimeMs }), (ageMs) => {
        const challenge = issueChallenge(deps, { kind: 'sign-in' });
        const issuedAt = challenge.expiresAtEpochMs - challengeLifetimeMs;
        const accepted = acceptChallenge(challenge, { kind: 'sign-in' }, issuedAt + ageMs);
        expect(accepted.ok).toBe(ageMs < challengeLifetimeMs);
      }),
    );
  });
});
