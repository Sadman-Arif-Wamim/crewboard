// A passkey authenticator in software, for tests. Every key is a throwaway P-256 key made by the
// test that uses it: no real account, device or biometric is involved anywhere. It only produces
// what an authenticator and browser would send; checking it is the server's job, done by its
// WebAuthn library.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/** The values the subset of CBOR below encodes: enough for attestation objects and COSE keys. */
type CborValue = number | string | Uint8Array | ReadonlyMap<CborValue, CborValue>;

function cborHead(majorType: number, length: number): Buffer {
  const major = majorType << 5;
  if (length < 24) {
    return Buffer.from([major | length]);
  }
  if (length < 0x100) {
    return Buffer.from([major | 24, length]);
  }
  if (length < 0x10000) {
    return Buffer.from([major | 25, length >> 8, length & 0xff]);
  }
  const head = Buffer.alloc(5);
  head[0] = major | 26;
  head.writeUInt32BE(length, 1);
  return head;
}

function cbor(value: CborValue): Buffer {
  if (typeof value === 'number') {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, text.length), text]);
  }
  if (value instanceof Uint8Array) {
    return Buffer.concat([cborHead(2, value.length), value]);
  }
  return Buffer.concat([
    cborHead(5, value.size),
    ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)]),
  ]);
}

const flags = { userPresent: 0x01, userVerified: 0x04, attestedCredential: 0x40 } as const;

function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

function base64url(bytes: Uint8Array | string): string {
  return Buffer.from(bytes).toString('base64url');
}

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** The P-256 public key as a COSE_Key, the form authenticators report it in. */
function coseKeyOf(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: 'jwk' });
  if (jwk.x === undefined || jwk.y === undefined) {
    throw new Error('Expected an EC public key.');
  }
  return cbor(
    new Map<CborValue, CborValue>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ]),
  );
}

interface StoredCredential {
  readonly id: Buffer;
  readonly rpId: string;
  readonly userHandle: string;
  readonly privateKey: KeyObject;
  signCount: number;
}

/** What a ceremony may do differently from an honest, verifying authenticator. */
export interface CeremonyOptions {
  /** The page's origin, as the browser reports it. Defaults to the test origin. */
  readonly origin?: string;
  /** Whether the person verified (PIN, biometric). Defaults to `true`. */
  readonly userVerified?: boolean;
}

export interface CreateOptions extends CeremonyOptions {
  /** What the browser reports in `credProps.rk`. Defaults to `true`. */
  readonly residentKey?: boolean;
}

export interface GetOptions extends CeremonyOptions {
  /** Which stored credential answers. Defaults to the most recent for the relying party. */
  readonly credentialId?: string;
  /** Corrupts the signature, as a forged assertion would. */
  readonly forgeSignature?: boolean;
}

/** The parts of creation options the authenticator reads. */
export interface CreationOptionsJson {
  readonly challenge: string;
  readonly rp: { readonly id?: string };
  readonly user: { readonly id: string };
}

/** The parts of request options the authenticator reads. */
export interface RequestOptionsJson {
  readonly challenge: string;
  readonly rpId?: string;
}

export const testOrigin = 'http://localhost:5173';
export const testRpId = 'localhost';

/** A discoverable-credential authenticator holding throwaway keys. */
export interface SoftwareAuthenticator {
  /** Answers `navigator.credentials.create()`, as `PublicKeyCredential.toJSON()` would. */
  create(options: CreationOptionsJson, overrides?: CreateOptions): Record<string, unknown>;
  /** Answers `navigator.credentials.get()`, as `PublicKeyCredential.toJSON()` would. */
  get(options: RequestOptionsJson, overrides?: GetOptions): Record<string, unknown>;
  /** The credential IDs it holds, in base64url, oldest first. */
  readonly credentialIds: () => readonly string[];
}

export function aSoftwareAuthenticator(): SoftwareAuthenticator {
  const credentials: StoredCredential[] = [];

  return {
    credentialIds: () => credentials.map((credential) => base64url(credential.id)),

    create: (options, overrides = {}) => {
      const rpId = options.rp.id ?? testRpId;
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const id = randomBytes(16);
      credentials.push({ id, rpId, userHandle: options.user.id, privateKey, signCount: 0 });

      const credentialIdLength = Buffer.alloc(2);
      credentialIdLength.writeUInt16BE(id.length);
      const authData = Buffer.concat([
        sha256(rpId),
        Buffer.from([
          flags.userPresent |
            flags.attestedCredential |
            (overrides.userVerified === false ? 0 : flags.userVerified),
        ]),
        uint32(0),
        Buffer.alloc(16), // AAGUID: all zeros, as with "none" attestation
        credentialIdLength,
        id,
        coseKeyOf(publicKey),
      ]);
      const clientDataJSON = JSON.stringify({
        type: 'webauthn.create',
        challenge: options.challenge,
        origin: overrides.origin ?? testOrigin,
        crossOrigin: false,
      });
      const attestationObject = cbor(
        new Map<CborValue, CborValue>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ]),
      );
      return {
        id: base64url(id),
        rawId: base64url(id),
        type: 'public-key',
        response: {
          clientDataJSON: base64url(clientDataJSON),
          attestationObject: base64url(attestationObject),
          transports: ['internal'],
        },
        authenticatorAttachment: 'platform',
        clientExtensionResults: { credProps: { rk: overrides.residentKey ?? true } },
      };
    },

    get: (options, overrides = {}) => {
      const rpId = options.rpId ?? testRpId;
      const candidates = credentials.filter(
        (credential) =>
          credential.rpId === rpId &&
          (overrides.credentialId === undefined ||
            base64url(credential.id) === overrides.credentialId),
      );
      const credential = candidates.at(-1);
      if (credential === undefined) {
        throw new Error('The authenticator holds no passkey for this relying party.');
      }
      credential.signCount += 1;
      const authData = Buffer.concat([
        sha256(rpId),
        Buffer.from([
          flags.userPresent | (overrides.userVerified === false ? 0 : flags.userVerified),
        ]),
        uint32(credential.signCount),
      ]);
      const clientDataJSON = JSON.stringify({
        type: 'webauthn.get',
        challenge: options.challenge,
        origin: overrides.origin ?? testOrigin,
        crossOrigin: false,
      });
      const signature = sign(
        'sha256',
        Buffer.concat([authData, sha256(clientDataJSON)]),
        credential.privateKey,
      );
      if (overrides.forgeSignature === true) {
        signature[signature.length - 1] = (signature.at(-1) ?? 0) ^ 0xff;
      }
      return {
        id: base64url(credential.id),
        rawId: base64url(credential.id),
        type: 'public-key',
        response: {
          clientDataJSON: base64url(clientDataJSON),
          authenticatorData: base64url(authData),
          signature: base64url(signature),
          userHandle: credential.userHandle,
        },
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
      };
    },
  };
}
