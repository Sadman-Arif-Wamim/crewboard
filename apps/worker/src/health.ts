// The worker's health check, and its metrics for Prometheus to scrape: a small HTTP endpoint
// that a container health check and the end-to-end tests poll. The worker has no other HTTP
// surface, so plain node:http is enough.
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
export const metricsPath = '/metrics';

/** The content type of the Prometheus text format. */
const metricsContentType = 'text/plain; version=0.0.4; charset=utf-8';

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

function pathOf(url: string | undefined): string | undefined {
  return (url ?? '').split('?', 1)[0];
}

/** Whether the request asks for the metrics, which the server answers with their text. */
export function isMetricsScrape(method: string | undefined, url: string | undefined): boolean {
  return pathOf(url) === metricsPath && (method === 'GET' || method === 'HEAD');
}

/**
 * Answers every request to the health server that is not a metrics scrape. The worker is healthy only while it is `RUNNING`:
 * polling Temporal for tasks. Any other state, starting, draining, stopped or failed, is a 503
 * that names the state.
 */
export function respondToHealthCheck(
  method: string | undefined,
  url: string | undefined,
  state: WorkerState,
): HealthResponse {
  const path = pathOf(url);
  if (path !== healthPath && path !== metricsPath) {
    return problem(404, 'Only /healthz and /metrics are served here.');
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return problem(405, `${path} accepts GET and HEAD only.`);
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
  /** Reads every metric, in Prometheus text format, on every scrape. */
  readonly metrics: () => Promise<string>;
  /** Told when the metrics could not be read; the scrape gets a 503. */
  readonly onMetricsError: (error: unknown) => void;
}

export interface HealthServer {
  /** The port actually bound, which differs from the requested one when that was 0. */
  readonly port: number;
  /** Stops accepting health checks and closes open connections. */
  readonly close: () => Promise<void>;
}

/** Starts the health server; rejects if it cannot listen, for example when the port is taken. */
export async function startHealthServer(options: HealthServerOptions): Promise<HealthServer> {
  function send(
    request: IncomingMessage,
    response: ServerResponse,
    answer: { readonly statusCode: number; readonly contentType: string; readonly body: string },
  ): void {
    response.writeHead(answer.statusCode, {
      'content-type': answer.contentType,
      'content-length': Buffer.byteLength(answer.body),
      'cache-control': 'no-store',
      ...(answer.statusCode === 405 ? { allow: 'GET, HEAD' } : {}),
    });
    response.end(request.method === 'HEAD' ? undefined : answer.body);
  }

  function sendJson(request: IncomingMessage, response: ServerResponse, answer: HealthResponse) {
    send(request, response, { ...answer, body: JSON.stringify(answer.body) });
  }

  async function sendMetrics(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let text: string;
    try {
      text = await options.metrics();
    } catch (error) {
      options.onMetricsError(error);
      sendJson(request, response, problem(503, 'The metrics could not be read.'));
      return;
    }
    send(request, response, { statusCode: 200, contentType: metricsContentType, body: text });
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (isMetricsScrape(request.method, request.url)) {
      void sendMetrics(request, response);
      return;
    }
    sendJson(
      request,
      response,
      respondToHealthCheck(request.method, request.url, options.workerState()),
    );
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
