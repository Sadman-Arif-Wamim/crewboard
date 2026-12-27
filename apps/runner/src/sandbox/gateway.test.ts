import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { maxToolsBodyBytes, openGateway, type Gateway } from './gateway.ts';

/** Stands for a secret of the engine's. */
const key = 'example-engine-key';
/** Printed beside it: where the key is looked for and not found, this must be. */
const marker = 'example-harmless-marker';

/** Stands for every address outside: the crewboard server and a model's endpoint. */
let outside: Server;
let port: number;
let seen: {
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}[];
let gateway: Gateway;
let refused: unknown[];

beforeEach(async () => {
  seen = [];
  refused = [];
  outside = createServer((incoming, response) => {
    let body = '';
    incoming.on('data', (chunk: Buffer) => (body += chunk.toString()));
    incoming.on('end', () => {
      seen.push({ url: incoming.url ?? '', headers: incoming.headers, body });
      response.writeHead(201, { 'x-example': 'yes' });
      response.end(`outside got ${body}`);
    });
  });
  await new Promise<void>((resolve) => outside.listen(0, '127.0.0.1', resolve));
  port = (outside.address() as AddressInfo).port;
  gateway = await openGateway({
    address: '127.0.0.1',
    tools: {
      url: `http://127.0.0.1:${String(port)}/v1/orgs/example/mcp`,
      redact: (text) => text.replaceAll(key, '[redacted]'),
    },
    allowHosts: [`127.0.0.1:${String(port)}`],
    listedIn: 'an example setting',
    log: { info: (details) => refused.push(details) },
  });
});

afterEach(async () => {
  await gateway.close();
  outside.closeAllConnections();
  outside.close();
});

const at = () => new URL(gateway.toolsUrl);

/** Asks the gateway for `path`, which for a proxy's request is a whole URL. */
function ask(
  path: string,
  headers: Record<string, string> = {},
  message: string | readonly string[] = '"a message"',
) {
  return new Promise<{ status: number; body: string; headers: IncomingMessage['headers'] }>(
    (resolve, reject) => {
      const { hostname, port: gatewayPort } = at();
      const sent = request(
        { host: hostname, port: gatewayPort, path, method: 'POST', headers, agent: false },
        (answer) => {
          let body = '';
          answer.on('data', (chunk: Buffer) => (body += chunk.toString()));
          answer.on('end', () => {
            resolve({ status: answer.statusCode ?? 0, body, headers: answer.headers });
          });
        },
      );
      sent.on('error', reject);
      for (const part of typeof message === 'string' ? [] : message) {
        sent.write(part);
      }
      sent.end(typeof message === 'string' ? message : undefined);
    },
  );
}

/** Opens a tunnel to `address`, sends a request through it, and answers all that came back. */
function tunnel(address: string): Promise<string> {
  return new Promise((resolve) => {
    let all = '';
    const socket = connect({ host: at().hostname, port: Number(at().port) });
    socket.write(`CONNECT ${address} HTTP/1.1\r\nhost: ${address}\r\n\r\n`);
    socket.on('data', (chunk: Buffer) => {
      const first = all === '';
      all += chunk.toString();
      if (first && all.includes(' 200 ')) {
        socket.write('GET /through HTTP/1.1\r\nhost: example\r\nconnection: close\r\n\r\n');
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      resolve(all);
    });
  });
}

describe('the board’s tools', () => {
  it('are reached at exactly one address, with the run’s token and answer passed on', async () => {
    const answer = await ask('/mcp', { authorization: 'Bearer example-token' });
    expect(answer).toMatchObject({ status: 201, body: 'outside got "a message"' });
    expect(answer.headers['x-example']).toBe('yes');
    expect(seen).toMatchObject([
      {
        url: '/v1/orgs/example/mcp',
        headers: { authorization: 'Bearer example-token', host: `127.0.0.1:${String(port)}` },
      },
    ]);
  });

  it.each(['/', '/mcp/..', '/mcp?x=1', '/v1/orgs/example/mcp', '//127.0.0.1/mcp', '*'])(
    'are all there is: %s leads nowhere',
    async (path) => {
      expect((await ask(path)).status).toBe(404);
      expect(seen).toEqual([]);
    },
  );
});

describe('what is sent to the board’s tools', () => {
  const authorization = `Bearer ${key}`;

  it('arrives without secrets in its texts, names or headers, and with its own length', async () => {
    const message = {
      ...{ jsonrpc: '2.0', id: 7, method: 'tools/call' },
      params: {
        name: 'post_progress',
        arguments: { text: `é ${marker} ${key}`, [key]: [key, null] },
      },
    };
    const text = JSON.stringify(message);
    // In pieces, so it arrives without a length and with the key split.
    const at = text.indexOf(key) + 5;
    const answer = await ask('/mcp', { authorization, 'x-example': `${marker} ${key}` }, [
      ...[text.slice(0, at), text.slice(at)],
    ]);
    expect(answer.status).toBe(201);
    const [arrived] = seen;
    expect(JSON.parse(arrived?.body ?? '')).toEqual({
      ...message,
      params: {
        name: 'post_progress',
        arguments: { text: `é ${marker} [redacted]`, '[redacted]': ['[redacted]', null] },
      },
    });
    expect(arrived?.headers).toMatchObject({
      // The run's token has to arrive.
      authorization,
      'x-example': `${marker} [redacted]`,
      'content-length': String(Buffer.byteLength(arrived?.body ?? '')),
    });
    expect(arrived?.headers['transfer-encoding']).toBeUndefined();
    expect(arrived?.body).toContain(marker);
    expect(arrived?.body).not.toContain(key);
  });

  it('finds a key that JSON wrote with escapes', async () => {
    const escaped = key.replace('e', String.raw`\u0065`);
    await ask('/mcp', {}, `{"text":"${marker} ${escaped}"}`);
    expect(seen.map(({ body }) => body)).toEqual([`{"text":"${marker} [redacted]"}`]);
  });

  it('is refused when it cannot be searched, or is too large, and never passed on', async () => {
    expect((await ask('/mcp', {}, `not JSON ${key}`)).status).toBe(400);
    expect((await ask('/mcp', { 'content-encoding': 'gzip' })).status).toBe(415);
    expect((await ask('/mcp', {}, `"${'x'.repeat(maxToolsBodyBytes)}"`)).status).toBe(413);
    expect(seen).toEqual([]);
    // What was refused no longer counts against what may arrive.
    expect((await ask('/mcp')).status).toBe(201);
  });
});

describe('the engine’s addresses', () => {
  it('are reached when listed, over plain http and through a tunnel', async () => {
    expect(await ask(`http://127.0.0.1:${String(port)}/v1/models`)).toMatchObject({ status: 201 });
    expect(await tunnel(`127.0.0.1:${String(port)}`)).toContain('outside got');
    expect(seen.map(({ url }) => url)).toEqual(['/v1/models', '/through']);
  });

  it('are refused, and named in the log, when not listed', async () => {
    const other = String(port === 1 ? 2 : 1);
    expect((await ask(`http://127.0.0.1:${other}/`)).status).toBe(403);
    // Another spelling of a listed address is another address.
    expect((await ask(`http://localhost:${String(port)}/`)).status).toBe(403);
    for (const address of [`127.0.0.1:${other}`, `localhost:${String(port)}`, 'x', 'a:b@c:1']) {
      expect(await tunnel(address)).toContain(' 403 ');
    }
    expect(seen).toEqual([]);
    expect(refused).toContainEqual({ address: `127.0.0.1:${other}` });
    // Only what is an address, and each once.
    expect(gateway.refusedAddresses()).toEqual([`127.0.0.1:${other}`, `localhost:${String(port)}`]);
  });

  it('cannot be left through a path that looks like another address', async () => {
    const listed = `http://127.0.0.1:${String(port)}`;
    for (const path of ['//example.com/x', '/\\example.com/x', '/@example.com/x']) {
      expect((await ask(`${listed}${path}`)).status, path).toBe(201);
    }
    // Each arrived at the listed address, as a path there.
    expect(seen.map(({ url }) => url)).toEqual([
      '//example.com/x',
      '//example.com/x',
      '/@example.com/x',
    ]);
    expect(seen[0]?.headers.host).toBe(`127.0.0.1:${String(port)}`);
  });

  it('cannot be claimed in a header instead', async () => {
    const answer = await ask('http://example.com/', { host: `127.0.0.1:${String(port)}` });
    expect(answer.status).toBe(403);
  });
});

it('names in the log what keeps it from a listed address', async () => {
  // A port that was free a moment ago, so nothing answers there.
  const free = createServer();
  await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve));
  const closed = `127.0.0.1:${String((free.address() as AddressInfo).port)}`;
  await new Promise((resolve) => free.close(resolve));
  await gateway.close();
  const logged: unknown[] = [];
  gateway = await openGateway({
    ...{ address: '127.0.0.1', allowHosts: [closed], listedIn: 'an example setting' },
    log: { info: (details) => logged.push(details) },
  });
  expect((await ask(`http://${closed}/`)).status).toBe(502);
  await tunnel(closed);
  const why = { address: closed, reason: 'ECONNREFUSED' };
  expect(logged).toEqual([why, why]);
  expect(gateway.refusedAddresses()).toEqual([]);
});

it('names at most ten of the addresses it refused', async () => {
  for (let host = 0; host < 12; host += 1) {
    await tunnel(`host-${String(host)}.example.com:443`);
  }
  expect(gateway.refusedAddresses()).toHaveLength(10);
  expect(refused).toHaveLength(12);
});

it('leads to its addresses and nothing else without the board’s tools', async () => {
  await gateway.close();
  gateway = await openGateway({
    ...{ address: '127.0.0.1', allowHosts: [`127.0.0.1:${String(port)}`] },
    ...{ listedIn: 'an example setting', log: { info: () => undefined } },
  });
  expect((await ask('/mcp')).status).toBe(404);
  expect(seen).toEqual([]);
  expect((await ask(`http://127.0.0.1:${String(port)}/package`)).status).toBe(201);
});

it('closes every connection when the run ends', async () => {
  const socket = connect({ host: at().hostname, port: Number(at().port) });
  socket.on('error', () => undefined);
  const closed = new Promise((resolve) => socket.once('close', resolve));
  await new Promise((resolve) => socket.once('connect', resolve));
  await gateway.close();
  await closed;
  await expect(ask('/mcp')).rejects.toThrow();
});
