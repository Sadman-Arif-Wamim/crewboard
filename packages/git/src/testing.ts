// For tests only: a certificate for a server on this machine, made for one test and thrown away. No
// key is ever committed, not even a fake one.
// Node can sign but not write certificates, so this puts the few fields of one together itself
// (RFC 5280, in DER).
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

function der(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const { length } = body;
  const size =
    length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const sequence = (...parts: readonly Uint8Array[]) => der(0x30, ...parts);
const hex = (digits: string) => Buffer.from(digits, 'hex');

/** 1.2.840.10045.4.3.2, ECDSA with SHA-256. */
const signedWith = sequence(der(0x06, hex('2a8648ce3d040302')));

/** A UTCTime, which has two digits for the year. */
function time(epochMs: number): Buffer {
  const digits = new Date(epochMs).toISOString().replace(/\D/g, '').slice(2, 14);
  return der(0x17, Buffer.from(`${digits}Z`));
}

/**
 * A self-signed certificate for 127.0.0.1 and `hostNames`, good for an hour, with its key. Both in
 * PEM.
 */
export function loopbackCertificate(...hostNames: readonly string[]): {
  readonly cert: string;
  readonly key: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  // 2.5.4.3, the common name.
  const name = sequence(
    der(0x31, sequence(der(0x06, hex('550403')), der(0x0c, Buffer.from('example')))),
  );
  // 2.5.29.17, the names it is good for: one IP address, and any host names.
  const names = sequence(
    der(0x06, hex('551d11')),
    der(
      0x04,
      sequence(
        der(0x87, Buffer.from([127, 0, 0, 1])),
        ...hostNames.map((hostName) => der(0x82, Buffer.from(hostName))),
      ),
    ),
  );
  const now = Date.now();
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    // Its first bit is off and its first byte is not zero, as a positive number is written.
    der(0x02, Buffer.from([1]), randomBytes(8)),
    ...[signedWith, name, sequence(time(now - 60_000), time(now + 3_600_000)), name],
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(names)),
  );
  const signature = der(0x03, Buffer.from([0]), sign('sha256', body, privateKey));
  const text = sequence(body, signedWith, signature).toString('base64');
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${text.replace(/.{64}(?=.)/g, '$&\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}
