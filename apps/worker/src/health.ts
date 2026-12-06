// The worker's health check: a small HTTP endpoint that a container health check and the
// end-to-end tests poll. The worker has no other HTTP surface, so plain node:http is enough.
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { State as WorkerState } from '@temporalio/worker';

export type { WorkerState };

/** What the health endpoint answers: a status code, a content type and a JSON body. */
export interface HealthResponse {
  readonly statusCode: 200 | 404 | 405 | 503;
  readonly contentType: 'application/json' | 'application/problem+json';
  readonly body: Readonly<Record<string, string | number>>;
}

export const healthPath = '/healthz';

/** How long a health check may take to send its request before the connection is dropped. */
const requestTimeoutMs = 5_000;

/** A problem response (RFC 9457); `extensions` are added as extension members. */
function problem(
  statusCode: 404 | 405 | 503,
  detail: string,
  extensions: Readonly<Record<string, string>> = {},
): HealthResponse {
  return {
    statusCode,
    contentType: 'application/problem+json',
    body: {
      type: 'about:blank',
      title: STATUS_CODES[statusCode] ?? '',
      status: statusCode,
      detail,
      ...extensions,
    },
  };
}

/**
 * Answers a request to the health server. The worker is healthy only while it is `RUNNING`:
 * polling Temporal for tasks. Any other state, starting, draining, stopped or failed, is a 503
 * that names the state.
 */
export function respondToHealthCheck(
  method: string | undefined,
  url: string | undefined,
  state: WorkerState,
): HealthResponse {
  const path = (url ?? '').split('?', 1)[0];
  if (path !== healthPath) {
    return problem(404, 'Only /healthz is served here.');
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return problem(405, 'The health check accepts GET and HEAD only.');
  }
  if (state !== 'RUNNING') {
    return problem(503, `The worker is ${state}.`, { worker: state });
  }
  return {
    statusCode: 200,
    contentType: 'application/json',
    body: { status: 'ok', worker: state },
  };
}

export interface HealthServerOptions {
  readonly host: string;
  readonly port: number;
  /** Reads the worker's current state on every request. */
  readonly workerState: () => WorkerState;
}

export interface HealthServer {
  /** The port actually bound, which differs from the requested one when that was 0. */
  readonly port: number;
  /** Stops accepting health checks and closes open connections. */
  readonly close: () => Promise<void>;
}

/** Starts the health server; rejects if it cannot listen, for example when the port is taken. */
export async function startHealthServer(options: HealthServerOptions): Promise<HealthServer> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const answer = respondToHealthCheck(request.method, request.url, options.workerState());
    const body = JSON.stringify(answer.body);
    response.writeHead(answer.statusCode, {
      'content-type': answer.contentType,
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      ...(answer.statusCode === 405 ? { allow: 'GET, HEAD' } : {}),
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  });
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = requestTimeoutMs;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  // listen() on a TCP host and port always reports an AddressInfo object, never a pipe name.
  const port = typeof address === 'object' && address !== null ? address.port : options.port;

  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) {
            resolve();
          } else {
            reject(error);
          }
        });
        server.closeAllConnections();
      }),
  };
}
