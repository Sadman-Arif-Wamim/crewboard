import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { PasskeyId } from '@crewboard/kernel';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  decidePasskeyRemoval,
  knownTransports,
  newPasskey,
  passkeyTransports,
  type Passkey,
} from './passkey.ts';
import { aCredential, aUserId } from './test-support.ts';

function someDeps() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(1);
  return { clock, ids: createSeededIdGenerator(clock, random), random };
}

describe('newPasskey', () => {
  it('records the credential for the person, unused so far', () => {
    const deps = someDeps();
    const userId = aUserId(deps);
    const credential = aCredential();
    const passkey = newPasskey(deps, userId, credential);
    expect(passkey).toEqual({
      ...credential,
      id: expect.any(String) as unknown,
      userId,
      createdAtEpochMs: deps.clock.nowEpochMs(),
      lastUsedAtEpochMs: null,
    });
    expect(PasskeyId.parse(passkey.id).ok).toBe(true);
  });

  it('stores the transports sorted and once each, as the database returns them', () => {
    const deps = someDeps();
    const credential = {
      ...aCredential(),
      transports: ['usb', 'internal', 'hybrid', 'usb'] as const,
    };
    expect(newPasskey(deps, aUserId(deps), credential).transports).toEqual([
      'hybrid',
      'internal',
      'usb',
    ]);
  });

  it('always yields sorted, distinct transports, whatever the browser reported', () => {
    const deps = someDeps();
    const userId = aUserId(deps);
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...passkeyTransports)), (transports) => {
        const stored = newPasskey(deps, userId, { ...aCredential(), transports }).transports;
        expect(stored).toEqual([...new Set(transports)].sort());
      }),
    );
  });
});

describe('knownTransports', () => {
  it('keeps the transports WebAuthn defines, once each and in a stable order', () => {
    expect(knownTransports(['usb', 'internal', 'usb', 'hybrid'])).toEqual([
      'hybrid',
      'internal',
      'usb',
    ]);
  });

  it('drops names WebAuthn does not define', () => {
    expect(knownTransports(['carrier-pigeon', 'nfc'])).toEqual(['nfc']);
  });
});

describe('decidePasskeyRemoval', () => {
  const deps = someDeps();
  const userId = aUserId(deps);
  const passkeys: readonly Passkey[] = [1, 2, 3].map((fill) =>
    newPasskey(deps, userId, aCredential(fill)),
  );
  const [first, second] = passkeys;
  if (first === undefined || second === undefined) {
    throw new Error('Expected three passkeys.');
  }

  it('allows removing a passkey while another remains', () => {
    expect(decidePasskeyRemoval([first, second], second.id)).toEqual({ ok: true, value: second });
  });

  it('refuses to remove the last passkey', () => {
    expect(decidePasskeyRemoval([first], first.id)).toEqual({
      ok: false,
      error: {
        code: 'LastPasskey',
        message: 'This is your last passkey. Add another before removing it.',
        passkeyId: first.id,
      },
    });
  });

  it('refuses a passkey the person does not have', () => {
    const unknown = PasskeyId.generate(deps.ids);
    expect(decidePasskeyRemoval(passkeys, unknown)).toEqual({
      ok: false,
      error: {
        code: 'PasskeyNotFound',
        message: 'You have no passkey with this ID.',
        passkeyId: unknown,
      },
    });
  });

  it('never lets a sequence of removals leave a person without a passkey', () => {
    fc.assert(
      fc.property(fc.array(fc.nat({ max: 5 }), { maxLength: 20 }), (picks) => {
        let remaining = passkeys;
        for (const pick of picks) {
          const target = passkeys[pick % passkeys.length];
          if (target === undefined) {
            continue;
          }
          const decision = decidePasskeyRemoval(remaining, target.id);
          if (decision.ok) {
            remaining = remaining.filter((passkey) => passkey.id !== decision.value.id);
          }
          expect(remaining.length).toBeGreaterThanOrEqual(1);
        }
      }),
    );
  });
});
