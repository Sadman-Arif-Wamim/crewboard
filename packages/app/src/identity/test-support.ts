// A stand-in for the WebAuthn verifier, for this package's tests. The server's tests run the real
// verifier against a software authenticator instead.
import type { Challenge } from '@crewboard/domain';
import { err, ok } from '@crewboard/kernel';
import type { PasskeyVerifier } from './ports.ts';

export interface FakeRegistration {
  readonly credentialId: Uint8Array;
  /** Whether the verifier accepts it. */
  readonly valid: boolean;
}

export interface FakeAssertion {
  readonly credentialId: Uint8Array;
  readonly valid: boolean;
  readonly signCount: number;
}

export interface FakeVerifier extends PasskeyVerifier<FakeRegistration, FakeAssertion> {
  /** The challenges the verifier was asked about, in order. */
  readonly seen: Challenge[];
}

export function aFakeVerifier(): FakeVerifier {
  const seen: Challenge[] = [];
  return {
    seen,
    verifyRegistration: (registration, challenge) => {
      seen.push(challenge);
      return Promise.resolve(
        registration.valid
          ? ok({
              credentialId: registration.credentialId,
              publicKey: new Uint8Array([1, 2, 3]),
              signCount: 0,
              transports: ['internal'],
            })
          : err({ code: 'PasskeyRejected', message: 'The registration did not verify.' }),
      );
    },
    verifyAssertion: (assertion, challenge) => {
      seen.push(challenge);
      return Promise.resolve(
        assertion.valid
          ? ok({ signCount: assertion.signCount })
          : err({ code: 'PasskeyRejected', message: 'The assertion did not verify.' }),
      );
    },
  };
}

export function aCredentialId(fill: number): Uint8Array {
  return new Uint8Array(16).fill(fill);
}

/** A W3C trace ID: 32 hex digits. */
export const exampleTraceId = '0af7651916cd43dd8448eb211c80319c';
