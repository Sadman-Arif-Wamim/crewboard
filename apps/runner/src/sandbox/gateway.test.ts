import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openGateway, type Gateway } from './gateway.ts';

/** Stands for every address outside: the crewboard server and a model's endpoint. */
let outside: Server;
let port: number;
let seen: { readonly url: string; readonly headers: IncomingMessage['headers'] }[];
let gateway: Gateway;
let refused: unknown[];

beforeEach(async () => {
  seen = [];
  refused = [];
  outside = createServer((incoming, response) => {
    seen.push({ url: incoming.url ?? '', headers: incoming.headers });
    let body = '';
    incoming.on('data', (chunk: Buffer) => (body += chunk.toString()));
    incoming.on('end', () => {
      response.writeHead(201, { 'x-example': 'yes' });
      response.end(`outside got ${body}`);
    });
  });
  await new Promise<void>((resolve) => outside.listen(0, '127.0.0.1', resolve));
  port = (outside.address() as AddressInfo).port;
  gateway = await openGateway({
    address: '127.0.0.1',
    toolsUrl: `http://127.0.0.1:${String(port)}/v1/orgs/example/mcp`,
    allowHosts: [`127.0.0.1:${String(port)}`],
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
function ask(path: string, headers: Record<string, string> = {}) {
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
      sent.end('a message');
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
    expect(answer).toMatchObject({ status: 201, body: 'outside got a message' });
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

it('closes every connection when the run ends', async () => {
  const socket = connect({ host: at().hostname, port: Number(at().port) });
  socket.on('error', () => undefined);
  const closed = new Promise((resolve) => socket.once('close', resolve));
  await new Promise((resolve) => socket.once('connect', resolve));
  await gateway.close();
  await closed;
  await expect(ask('/mcp')).rejects.toThrow();
});
