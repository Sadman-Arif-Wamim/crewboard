// A host of git repositories on this machine, for tests of cloning (ADR 0053). It speaks git's
// protocol itself, without git, so it can also answer what no honest host would. It counts what it
// receives: a refused address must never have been sent anything.
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CloneNetwork } from '../repositories/clone-address.ts';
import { packedObject } from './bundles.ts';

export type Answer = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

export interface GitHost {
  readonly port: number;
  /** The method and path of every request so far. */
  readonly requests: readonly string[];
  /** Every connection so far, whether or not a request followed. */
  readonly connections: () => number;
  /** How many connections are still open. */
  readonly open: () => Promise<number>;
  /** Reaches this host by any name, trusting its certificate. */
  readonly network: CloneNetwork;
  readonly close: () => Promise<void>;
}

/** Starts a host that gives every request `answer`. It keeps its certificate file in `folder`. */
export async function aGitHost(input: {
  readonly certificate: { readonly cert: string; readonly key: string };
  readonly folder: string;
  readonly answer: Answer;
  readonly address?: string;
  readonly port?: number;
}): Promise<GitHost> {
  const { certificate, folder, answer, address = '127.0.0.1', port = 0 } = input;
  const requests: string[] = [];
  let connections = 0;
  const server = createServer(certificate, (request, response) => {
    requests.push(`${request.method ?? ''} ${request.url ?? ''}`);
    void answer(request, response);
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, resolve);
  });
  // Safe: a server that listens on a TCP port has an AddressInfo.
  const listening = server.address() as AddressInfo;
  const certificateFile = join(folder, `certificate-${address}-${String(listening.port)}.pem`);
  await writeFile(certificateFile, certificate.cert);
  return {
    port: listening.port,
    requests,
    connections: () => connections,
    open: () =>
      new Promise((resolve, reject) => {
        server.getConnections((error, count) => {
          if (error === null) {
            resolve(count);
          } else {
            reject(error);
          }
        });
      }),
    network: {
      lookup: () => Promise.resolve([address]),
      isAllowedAddress: () => true,
      port: listening.port,
      certificateFile: certificateFile.replaceAll('\\', '/'),
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Answers with a status, and a body or headers if it needs them. */
export function withStatus(
  status: number,
  headers: Readonly<Record<string, string>> = {},
  body = '',
): Answer {
  return (_request, response) => {
    response.writeHead(status, headers).end(body);
  };
}

/** A line of git's protocol: its length in hexadecimal, then its text. */
const line = (text: string) => `${(text.length + 4).toString(16).padStart(4, '0')}${text}`;

export interface OfferedRefs {
  /** Each ref and its commit, HEAD first. */
  readonly refs: readonly (readonly [ref: string, commit: string])[];
  readonly objectFormat?: string;
  /** Commits whose parents the host says it lacks, as a shallow clone does. */
  readonly shallow?: readonly string[];
}

/** Offers `refs`, and answers whatever is asked for with what `sendPack` writes. */
export function offering(
  { refs, objectFormat = 'sha1', shallow = [] }: OfferedRefs,
  sendPack: (response: ServerResponse) => void | Promise<void>,
): Answer {
  const capabilities = `shallow object-format=${objectFormat} agent=example`;
  const none = ['0'.repeat(40), 'capabilities^{}'] as const;
  const listed = refs.length === 0 ? [none] : refs.map(([ref, commit]) => [commit, ref] as const);
  const advertised = [
    ...listed.map(([commit, ref], index) =>
      line(`${commit} ${ref}${index === 0 ? `\0${capabilities}` : ''}\n`),
    ),
    ...shallow.map((commit) => line(`shallow ${commit}\n`)),
  ];
  return async (request, response) => {
    if (request.method === 'GET') {
      const service = `${line('# service=git-upload-pack\n')}0000`;
      response
        .writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' })
        .end(`${service}${advertised.join('')}0000`);
      return;
    }
    request.resume();
    response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' });
    response.write(line('NAK\n'));
    await sendPack(response);
  };
}

/**
 * Offers what a bundle holds, and sends all of it, whatever was asked for: a hostile host may send
 * more than the branch, just as a bundle holds more.
 */
export function offeringBundle(
  bundle: Buffer,
  more: Pick<OfferedRefs, 'shallow'> & { readonly cutAt?: number } = {},
): Answer {
  const headerEnd = bundle.indexOf('\n\n');
  const refs = bundle
    .subarray(0, headerEnd)
    .toString()
    .split('\n')
    .filter((text) => /^[0-9a-f]{40} /.test(text))
    .map((text) => [text.slice(41), text.slice(0, 40)] as const);
  const isHead = ([ref]: readonly [string, string]) => ref === 'HEAD';
  const headFirst = [...refs.filter(isHead), ...refs.filter((ref) => !isHead(ref))];
  return offering({ refs: headFirst, ...more }, (response) => {
    response.end(bundle.subarray(headerEnd + 2, more.cutAt));
  });
}

/** Offers one commit, and sends files of random bytes for as long as anyone listens. */
export function offeringWithoutEnd(input: {
  readonly fileBytes: number;
  readonly pauseMs: number;
}): Answer {
  const blob = 3;
  return offering({ refs: [['HEAD', '1'.repeat(40)]] }, async (response) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(1_000_000);
    response.write(Buffer.concat([Buffer.from('PACK\0\0\0\u0002', 'latin1'), count]));
    while (!response.destroyed) {
      if (response.writableNeedDrain) {
        await sleep(1);
        continue;
      }
      response.write(packedObject(blob, randomBytes(input.fileBytes)));
      await sleep(input.pauseMs);
    }
  });
}
