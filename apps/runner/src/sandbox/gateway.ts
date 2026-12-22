// The only way out of the sandbox (ADR 0045). Docker gives the sandbox's network no route anywhere,
// and the runner is the only other machine on it. For one run at a time the runner listens there,
// and passes on two things: calls to the board's tools, to exactly this organization's MCP address,
// and connections to the addresses the operator listed for the run's engine. It decides by the
// address as the operator wrote it and looks the name up itself, so nothing the agent does to names
// inside the sandbox matters.
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, isIPv6, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

/** Bounds what a hostile agent can make the runner hold open. */
const maxConnections = 64;
const connectTimeoutMs = 10_000;

export interface GatewayOptions {
  /** The runner's own address on the sandbox's network: it listens nowhere else. */
  readonly address: string;
  /** Where the organization's agents reach the board's tools. */
  readonly toolsUrl: string;
  /** The engine's addresses, each `host:port` in lower case. */
  readonly allowHosts: readonly string[];
  readonly log: { info(details: Record<string, unknown>, message: string): void };
}

export interface Gateway {
  /** What the agent is given as the address of the board's tools. */
  readonly toolsUrl: string;
  /** The variables that send an engine's other connections here. */
  readonly env: Readonly<Record<string, string>>;
  /** Stops listening and breaks every connection. */
  close(): Promise<void>;
}

/** Headers that belong to one connection and are never passed on. */
const connectionHeaders = new Set([
  'connection',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function passedOn(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const named = new Set(
    (headers.connection ?? '')
      .toLowerCase()
      .split(',')
      .map((name) => name.trim()),
  );
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !connectionHeaders.has(name) && !named.has(name)),
  );
}

function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
  response.end(`${message}\n`);
}

/** Sends the request on to `target`, and its answer back, streaming both. */
function relay(incoming: IncomingMessage, response: ServerResponse, target: URL): void {
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const outgoing = send(target, {
    method: incoming.method,
    headers: { ...passedOn(incoming.headers), host: target.host },
    // A connection of its own, closed after: none is left for another run to reuse.
    agent: false,
  });
  outgoing.on('response', (answer) => {
    response.writeHead(answer.statusCode ?? 502, passedOn(answer.headers));
    answer.pipe(response);
    answer.on('error', () => response.destroy());
  });
  outgoing.on('error', () => {
    if (response.headersSent) {
      response.destroy();
    } else {
      refuse(response, 502, 'The address could not be reached.');
    }
  });
  response.on('close', () => outgoing.destroy());
  incoming.pipe(outgoing);
}

/** `host:port` as the operator's list has it; undefined for anything that is not one. */
function addressOf(target: string): string | undefined {
  return /^[a-z0-9.-]+:\d{1,5}$/i.test(target) ? target.toLowerCase() : undefined;
}

export async function openGateway(options: GatewayOptions): Promise<Gateway> {
  const allowed = new Set(options.allowHosts);
  const tools = new URL(options.toolsUrl);
  const tunnels = new Set<Duplex>();

  /** Whether the engine may reach the address. A refusal is logged: it may be a missing entry. */
  const mayReach = (address: string | undefined): address is string => {
    const may = address !== undefined && allowed.has(address);
    if (!may) {
      options.log.info(
        { address: address ?? 'not an address' },
        'refused a connection out of the sandbox: the engine’s allow_hosts does not list it',
      );
    }
    return may;
  };

  const server = createServer({ maxHeaderSize: 16 * 1024 }, (request, response) => {
    const url = request.url ?? '';
    if (url === '/mcp') {
      relay(request, response, tools);
      return;
    }
    // A proxy's request for plain http names the whole address.
    const target = /^http:\/\//i.test(url) && URL.canParse(url) ? new URL(url) : undefined;
    if (target === undefined) {
      refuse(response, 404, 'There is nothing here.');
      return;
    }
    if (!mayReach(addressOf(`${target.hostname}:${target.port === '' ? '80' : target.port}`))) {
      refuse(response, 403, 'This address is not listed for this engine.');
      return;
    }
    relay(request, response, target);
  });
  server.maxConnections = maxConnections;

  server.on('connect', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    tunnels.add(socket);
    socket.on('close', () => tunnels.delete(socket));
    socket.on('error', () => socket.destroy());
    const address = addressOf(request.url ?? '');
    if (!mayReach(address)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
      return;
    }
    const split = address.lastIndexOf(':');
    const out: Socket = connect({
      host: address.slice(0, split),
      port: Number(address.slice(split + 1)),
    });
    out.setTimeout(connectTimeoutMs, () => out.destroy());
    out.once('connect', () => {
      out.setTimeout(0);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      out.write(head);
      out.pipe(socket);
      socket.pipe(out);
    });
    out.on('error', () => out.destroy());
    out.on('close', () => socket.destroy());
    socket.on('close', () => out.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, options.address, resolve);
  });
  // Listening on an address and port, so not the name of a pipe.
  const { port } = server.address() as AddressInfo;
  const host = isIPv6(options.address) ? `[${options.address}]` : options.address;
  const base = `http://${host}:${String(port)}`;
  const direct = `${options.address},localhost,127.0.0.1,::1`;
  return {
    toolsUrl: `${base}/mcp`,
    env: {
      // Programs disagree on the case. Node.js reads these only when told to.
      ...{ HTTP_PROXY: base, HTTPS_PROXY: base, NO_PROXY: direct },
      ...{ http_proxy: base, https_proxy: base, no_proxy: direct },
      NODE_USE_ENV_PROXY: '1',
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
        for (const socket of tunnels) {
          socket.destroy();
        }
      }),
  };
}
