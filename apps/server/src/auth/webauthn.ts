import type { CredentialResponse, PasskeyVerifier, Person } from '@crewboard/app';
import { knownTransports, type Challenge, type Passkey } from '@crewboard/domain';
import { err, ok, type Result } from '@crewboard/kernel';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { WebAuthnConfig } from '../config.ts';
import type { AuthenticationResponseBody, RegistrationResponseBody } from './schemas.ts';

/** A registration as the route parsed it, with its credential ID decoded. */
export interface ParsedRegistration extends CredentialResponse {
  readonly response: RegistrationResponseBody;
}

/** An assertion as the route parsed it, with its credential ID decoded. */
export interface ParsedAssertion extends CredentialResponse {
  readonly response: AuthenticationResponseBody;
}

/** How long the browser waits for the person, inside the challenge's five minutes. */
const ceremonyTimeoutMs = 120_000;

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** A copy backed by its own ArrayBuffer, which the library's types require. */
function ownBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

/** The user handle an authenticator stores with a passkey: the person's ID as UTF-8. */
function userHandleOf(userId: string): Uint8Array<ArrayBuffer> {
  return ownBytes(new TextEncoder().encode(userId));
}

export function decodeCredentialId(rawId: string): Uint8Array {
  return new Uint8Array(Buffer.from(rawId, 'base64url'));
}

function rejected(message: string): Result<never, { code: 'PasskeyRejected'; message: string }> {
  return err({ code: 'PasskeyRejected', message });
}

export interface WebAuthn {
  readonly verifier: PasskeyVerifier<ParsedRegistration, ParsedAssertion>;
  /** Options for creating a discoverable passkey, with user verification required. */
  creationOptions(input: {
    readonly challenge: Challenge;
    readonly person: Person;
    readonly existing: readonly Passkey[];
  }): Promise<PublicKeyCredentialCreationOptionsJSON>;
  /** Options for signing in with any passkey for this site, with user verification required. */
  requestOptions(challenge: Challenge): Promise<PublicKeyCredentialRequestOptionsJSON>;
}

/**
 * Passkeys through SimpleWebAuthn, a maintained WebAuthn library: no signature is checked by
 * hand. Every ceremony requires user verification, and a passkey must be discoverable, so
 * signing in needs no user identifier.
 */
export function createWebAuthn(config: WebAuthnConfig): WebAuthn {
  const expected = {
    expectedOrigin: [...config.allowedOrigins],
    expectedRPID: config.rpId,
    requireUserVerification: true,
  };

  return {
    creationOptions: ({ challenge, person, existing }) =>
      generateRegistrationOptions({
        rpName: config.rpName,
        rpID: config.rpId,
        userID: userHandleOf(person.id),
        userName: person.displayName,
        userDisplayName: person.displayName,
        challenge: ownBytes(challenge.bytes),
        timeout: ceremonyTimeoutMs,
        attestationType: 'none',
        excludeCredentials: existing.map((passkey) => ({
          id: base64url(passkey.credentialId),
          transports: [...passkey.transports],
        })),
        authenticatorSelection: {
          residentKey: 'required',
          requireResidentKey: true,
          userVerification: 'required',
        },
        extensions: { credProps: true },
      }),

    requestOptions: (challenge) =>
      generateAuthenticationOptions({
        rpID: config.rpId,
        challenge: ownBytes(challenge.bytes),
        timeout: ceremonyTimeoutMs,
        userVerification: 'required',
      }),

    verifier: {
      verifyRegistration: async ({ response }, challenge) => {
        // Browsers that report credProps say whether the passkey is discoverable; one that is
        // not could never sign in without a user identifier.
        if (response.clientExtensionResults.credProps?.rk === false) {
          return rejected('The passkey must be discoverable (a resident key).');
        }
        try {
          const verification = await verifyRegistrationResponse({
            // Safe: the route's schema matches RegistrationResponseJSON field for field, and Zod
            // leaves absent optional fields out rather than setting them to undefined.
            response: response as RegistrationResponseJSON,
            expectedChallenge: base64url(challenge.bytes),
            ...expected,
          });
          if (!verification.verified) {
            return rejected('The passkey registration did not verify.');
          }
          const { credential } = verification.registrationInfo;
          return ok({
            credentialId: decodeCredentialId(credential.id),
            publicKey: new Uint8Array(credential.publicKey),
            signCount: credential.counter,
            transports: knownTransports(
              response.response.transports ?? credential.transports ?? [],
            ),
          });
        } catch (error) {
          return rejected(
            `The passkey registration did not verify: ${error instanceof Error ? error.message : 'unknown reason'}`,
          );
        }
      },

      verifyAssertion: async ({ response }, challenge, passkey) => {
        const userHandle = response.response.userHandle;
        if (userHandle !== undefined && userHandle !== base64url(userHandleOf(passkey.userId))) {
          return rejected('The passkey belongs to someone else.');
        }
        try {
          const verification = await verifyAuthenticationResponse({
            // Safe: as for registrations, the schema matches AuthenticationResponseJSON.
            response: response as AuthenticationResponseJSON,
            expectedChallenge: base64url(challenge.bytes),
            ...expected,
            credential: {
              id: base64url(passkey.credentialId),
              publicKey: ownBytes(passkey.publicKey),
              counter: passkey.signCount,
              transports: [...passkey.transports],
            },
          });
          return verification.verified
            ? ok({ signCount: verification.authenticationInfo.newCounter })
            : rejected('The passkey assertion did not verify.');
        } catch (error) {
          return rejected(
            `The passkey assertion did not verify: ${error instanceof Error ? error.message : 'unknown reason'}`,
          );
        }
      },
    },
  };
}
