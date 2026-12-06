import {
  PasskeyId,
  err,
  ok,
  type Clock,
  type IdGenerator,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type { LastPasskey, PasskeyNotFound } from './errors.ts';

/** The ways a browser can reach an authenticator, as WebAuthn names them. */
export const passkeyTransports = [
  'ble',
  'cable',
  'hybrid',
  'internal',
  'nfc',
  'smart-card',
  'usb',
] as const;
export type PasskeyTransport = (typeof passkeyTransports)[number];

/** Keeps the transports WebAuthn defines, sorted and once each, and drops anything else. */
export function knownTransports(names: readonly string[]): readonly PasskeyTransport[] {
  return passkeyTransports.filter((transport) => names.includes(transport));
}

/** What a verified registration proves about a new credential. */
export interface RegisteredCredential {
  /** The authenticator's ID for the credential, unique across every person. */
  readonly credentialId: Uint8Array;
  /** The credential's public key, COSE-encoded. */
  readonly publicKey: Uint8Array;
  readonly signCount: number;
  readonly transports: readonly PasskeyTransport[];
}

/** A passkey a person registered. */
export interface Passkey extends RegisteredCredential {
  readonly id: PasskeyId;
  readonly userId: UserId;
  readonly createdAtEpochMs: number;
  /** `null` until the passkey is first used to sign in. */
  readonly lastUsedAtEpochMs: number | null;
}

export interface PasskeyDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
}

/** A new passkey for `userId` from a verified registration. */
export function newPasskey(
  deps: PasskeyDeps,
  userId: UserId,
  credential: RegisteredCredential,
): Passkey {
  return {
    ...credential,
    transports: knownTransports(credential.transports),
    id: PasskeyId.generate(deps.ids),
    userId,
    createdAtEpochMs: deps.clock.nowEpochMs(),
    lastUsedAtEpochMs: null,
  };
}

/**
 * Decides whether a person may remove one of their passkeys, given all of them. They may, unless
 * it is their last: without a passkey they could never sign in again.
 */
export function decidePasskeyRemoval(
  passkeys: readonly Passkey[],
  passkeyId: PasskeyId,
): Result<Passkey, PasskeyNotFound | LastPasskey> {
  const passkey = passkeys.find((candidate) => candidate.id === passkeyId);
  if (passkey === undefined) {
    return err({
      code: 'PasskeyNotFound',
      message: 'You have no passkey with this ID.',
      passkeyId,
    });
  }
  if (passkeys.length === 1) {
    return err({
      code: 'LastPasskey',
      message: 'This is your last passkey. Add another before removing it.',
      passkeyId,
    });
  }
  return ok(passkey);
}
