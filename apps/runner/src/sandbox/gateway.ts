// The only way out of the sandbox (ADR 0045). Docker gives the sandbox's network no route anywhere,
// and the runner is the only other machine on it. For one run at a time the runner listens there,
// and passes on two things: calls to the board's tools, to exactly this organization's MCP address,
// and connections to the addresses the operator listed for the run's engine. It decides by the
// address as the operator wrote it and looks the name up itself, so nothing the agent does to names
// inside the sandbox matters. A project's setup command gets a gateway of its own (ADR 0054), which
// leads to the addresses listed for setup and not to the board's tools.
//
// What an agent sends to the board's tools is stored and shown, and does not pass through the rest
// of the runner, so its secrets are taken out here (ADR 0046). An engine that runs without a
// sandbox gets a gateway for that alone.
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
import { isRefusedAddress, maxRefusedAddresses } from '@crewboard/domain';

/** Bounds what a hostile agent can make the runner hold open. */
const maxConnections = 64;
const connectTimeoutMs = 10_000;

/** The largest message the server takes at its highest setting: 1 MiB of text, escaped as JSON. */
export const maxToolsBodyBytes = 6 * 1024 * 1024 + 64 * 1024;
/** The most that all messages still arriving may hold together. */
const maxArrivingBytes = 4 * maxToolsBodyBytes;

export interface GatewayOptions {
  /** The runner's own address on the sandbox's network: it listens nowhere else. */
  readonly address: string;
  /** The way to the board's tools. Without it there is none. */
  readonly tools?: {
    /** Where the organization's agents reach them. */
    readonly url: string;
    /** Takes the run's token and the engine's secrets out of what is sent to them. */
    readonly redact: (text: string) => string;
  };
  /** The addresses it leads to, each `host:port` in lower case. */
  readonly allowHosts: readonly string[];
  /** The setting that holds them, as the log names it. */
  readonly listedIn: string;
  readonly log: { info(details: Record<string, unknown>, message: string): void };
}

export interface Gateway {
  /** What the agent is given as the address of the board's tools. It leads nowhere without them. */
  readonly toolsUrl: string;
  /** The variables that send an engine's other connections here. */
  readonly env: Readonly<Record<string, string>>;
  /** The addresses it refused so far, each once, and at most as many as a run's result names. */
  refusedAddresses(): readonly string[];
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

/** A machine the gateway connects to: always one the operator wrote, never the agent's spelling. */
interface Destination {
  readonly hostname: string;
  readonly port: number;
}

/** A request's headers and body as they are sent on in place of the agent's own. */
interface Rewritten {
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

/**
 * Sends the request on to `to`, asking it for `path`, and its answer back, streaming both, unless
 * the request was read and `rewritten` already. `failed` is told why, if the connection fails.
 */
function relay(
  incoming: IncomingMessage,
  response: ServerResponse,
  to: Destination & { readonly secure: boolean; readonly hostHeader: string },
  path: string,
  failed: (error: Error) => void,
  rewritten?: Rewritten,
): void {
  const outgoing = (to.secure ? httpsRequest : httpRequest)({
    hostname: to.hostname,
    port: to.port,
    // Only what is asked for there. Kept apart from the machine, so no path can name another.
    path,
    method: incoming.method,
    headers: {
      ...(rewritten?.headers ?? passedOn(incoming.headers)),
      ...(rewritten === undefined ? {} : { 'content-length': rewritten.body.length }),
      host: to.hostHeader,
    },
    // A connection of its own, closed after: none is left for another run to reuse.
    agent: false,
  });
  outgoing.on('response', (answer) => {
    response.writeHead(answer.statusCode ?? 502, passedOn(answer.headers));
    answer.pipe(response);
    answer.on('error', () => response.destroy());
  });
  outgoing.on('error', (error) => {
    if (response.headersSent) {
      response.destroy();
    } else {
      // Breaking off because the program has gone away is no failure.
      if (!response.destroyed) {
        failed(error);
      }
      refuse(response, 502, 'The address could not be reached.');
    }
  });
  response.on('close', () => outgoing.destroy());
  if (rewritten === undefined) {
    incoming.pipe(outgoing);
  } else {
    outgoing.end(rewritten.body);
  }
}

/** Every text in a JSON value redacted, the names of its fields too. */
function redactJson(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJson(item, redact));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([name, field]) => [redact(name), redactJson(field, redact)]),
    );
  }
  return value;
}

/** The message without its secrets; undefined if it is not JSON, and so cannot be searched. */
function redactBody(body: Buffer, redact: (text: string) => string): Buffer | undefined {
  if (body.length === 0) {
    return body;
  }
  try {
    return Buffer.from(JSON.stringify(redactJson(JSON.parse(body.toString('utf8')), redact)));
  } catch {
    // Not JSON, or nested too deeply to read.
    return undefined;
  }
}

/** The headers without secrets, except the one that must carry the run's token. */
function redactHeaders(
  headers: IncomingHttpHeaders,
  redact: (text: string) => string,
): IncomingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      name === 'authorization' || value === undefined
        ? value
        : Array.isArray(value)
          ? value.map(redact)
          : redact(value),
    ]),
  );
}

/** `host:port` as the operator's list has it; undefined for anything that is not one. */
function addressOf(target: string): string | undefined {
  return /^[a-z0-9.-]+:\d{1,5}$/i.test(target) ? target.toLowerCase() : undefined;
}

/** The board's tools as a destination, and their path there. */
function toolsAt(toolsUrl: string) {
  const { protocol, hostname, port, host, pathname, search } = new URL(toolsUrl);
  const secure = protocol === 'https:';
  return {
    // URL puts an IPv6 address in brackets, and a connection takes it without them.
    hostname: hostname.replace(/^\[|\]$/g, ''),
    port: port === '' ? (secure ? 443 : 80) : Number(port),
    secure,
    hostHeader: host,
    path: `${pathname}${search}`,
  };
}

/** A listed `host:port`, split. */
function destinationOf(address: string): Destination {
  const split = address.lastIndexOf(':');
  return { hostname: address.slice(0, split), port: Number(address.slice(split + 1)) };
}

export async function openGateway(options: GatewayOptions): Promise<Gateway> {
  const allowed = new Map(
    options.allowHosts.map((address) => [address, destinationOf(address)] as const),
  );
  const tools =
    options.tools === undefined ? undefined : { ...options.tools, at: toolsAt(options.tools.url) };
  const refused = new Set<string>();
  const tunnels = new Set<Duplex>();
  let arrivingBytes = 0;

  /** A program sees only that it failed. The reason, such as a name that has no address, is here. */
  const couldNotReach =
    ({ hostname, port }: Destination) =>
    (error: Error) => {
      const reason = 'code' in error ? error.code : error.message;
      const address = `${hostname}:${String(port)}`;
      options.log.info({ address, reason }, 'could not reach an address for the sandbox');
    };

  /** The whole body; undefined if the agent went away, or if it is too much. */
  const bodyOf = (incoming: IncomingMessage) =>
    new Promise<Buffer | 'too-large' | undefined>((resolve) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      const settle = (result: Buffer | 'too-large' | undefined) => {
        incoming.off('data', onData);
        arrivingBytes -= bytes;
        bytes = 0;
        resolve(result);
      };
      const onData = (chunk: Buffer) => {
        chunks.push(chunk);
        bytes += chunk.length;
        arrivingBytes += chunk.length;
        if (bytes > maxToolsBodyBytes || arrivingBytes > maxArrivingBytes) {
          settle('too-large');
          // Read to nowhere, so the agent gets to read the answer.
          incoming.resume();
        }
      };
      incoming.on('data', onData);
      incoming.once('end', () => {
        settle(Buffer.concat(chunks));
      });
      incoming.once('error', () => {
        settle(undefined);
      });
      incoming.once('close', () => {
        settle(undefined);
      });
    });

  /** Passes a call of the board's tools on, once it has been read whole and redacted. */
  const relayToTools = async (
    { at, redact }: NonNullable<typeof tools>,
    request: IncomingMessage,
    response: ServerResponse,
  ) => {
    if ((request.headers['content-encoding'] ?? 'identity') !== 'identity') {
      refuse(response, 415, 'Send the message without compression.');
      return;
    }
    const sent = await bodyOf(request);
    if (sent === undefined || response.destroyed) {
      return;
    }
    if (sent === 'too-large') {
      refuse(response, 413, 'The message is too large.');
      return;
    }
    const body = redactBody(sent, redact);
    if (body === undefined) {
      refuse(response, 400, 'The message is not JSON.');
      return;
    }
    const headers = redactHeaders(passedOn(request.headers), redact);
    relay(request, response, at, at.path, couldNotReach(at), { headers, body });
  };

  /**
   * The operator's own entry for an address the agent named; undefined if there is none. A refusal
   * is logged: it may be a missing entry.
   */
  const listed = (address: string | undefined): Destination | undefined => {
    const entry = address === undefined ? undefined : allowed.get(address);
    if (entry === undefined) {
      options.log.info(
        { address: address ?? 'not an address' },
        `refused a connection out of the sandbox: ${options.listedIn} does not list it`,
      );
      if (
        address !== undefined &&
        isRefusedAddress(address) &&
        refused.size < maxRefusedAddresses
      ) {
        refused.add(address);
      }
    }
    return entry;
  };

  const server = createServer({ maxHeaderSize: 16 * 1024 }, (request, response) => {
    const url = request.url ?? '';
    if (url === '/mcp' && tools !== undefined) {
      void relayToTools(tools, request, response);
      return;
    }
    // A proxy's request for plain http names the whole address.
    const target = /^http:\/\//i.test(url) && URL.canParse(url) ? new URL(url) : undefined;
    if (target === undefined) {
      refuse(response, 404, 'There is nothing here.');
      return;
    }
    const to = listed(addressOf(`${target.hostname}:${target.port === '' ? '80' : target.port}`));
    if (to === undefined) {
      refuse(response, 403, 'This runner does not list this address.');
      return;
    }
    const hostHeader = to.port === 80 ? to.hostname : `${to.hostname}:${String(to.port)}`;
    const path = `${target.pathname}${target.search}`;
    relay(request, response, { ...to, secure: false, hostHeader }, path, couldNotReach(to));
  });
  server.maxConnections = maxConnections;

  server.on('connect', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    tunnels.add(socket);
    socket.on('close', () => tunnels.delete(socket));
    socket.on('error', () => socket.destroy());
    const to = listed(addressOf(request.url ?? ''));
    if (to === undefined) {
      socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
      return;
    }
    const out: Socket = connect({ host: to.hostname, port: to.port });
    out.setTimeout(connectTimeoutMs, () => out.destroy(new Error('it did not answer in time')));
    const notReached = couldNotReach(to);
    out.once('connect', () => {
      out.setTimeout(0);
      out.off('error', notReached);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      out.write(head);
      out.pipe(socket);
      socket.pipe(out);
    });
    out.on('error', notReached);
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
    refusedAddresses: () => [...refused],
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
