import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

// Smoke test for the Compose stack: proves each service answers on its published port with its
// own protocol. Ports follow compose.yaml, and the same CREWBOARD_* variables override them.

const host = process.env['CREWBOARD_STACK_HOST'] ?? '127.0.0.1';
const requestTimeoutMs = 5_000;

function portOf(variable: string, fallback: number): number {
  const value = process.env[variable];
  return value === undefined ? fallback : Number(value);
}

const ports = {
  postgres: portOf('CREWBOARD_POSTGRES_PORT', 5432),
  temporal: portOf('CREWBOARD_TEMPORAL_PORT', 7233),
  temporalUi: portOf('CREWBOARD_TEMPORAL_UI_PORT', 8233),
  s3: portOf('CREWBOARD_S3_PORT', 9000),
  jaegerUi: portOf('CREWBOARD_JAEGER_UI_PORT', 16686),
  otlpHttp: portOf('CREWBOARD_OTLP_HTTP_PORT', 4318),
};

function url(port: number, path: string): string {
  return `http://${host}:${String(port)}${path}`;
}

function get(port: number, path: string): Promise<Response> {
  return fetch(url(port, path), { signal: AbortSignal.timeout(requestTimeoutMs) });
}

/** Sends bytes to a TCP port and resolves with the first chunk of the reply. */
function exchange(port: number, request: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, timeout: requestTimeoutMs });
    socket.once('connect', () => socket.write(request));
    socket.once('data', (reply: Buffer | string) => {
      socket.destroy();
      resolve(Buffer.isBuffer(reply) ? reply : Buffer.from(reply, 'latin1'));
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(
        new Error(`No reply from ${host}:${String(port)} within ${String(requestTimeoutMs)} ms.`),
      );
    });
    socket.once('error', reject);
  });
}

/** Resolves once a TCP connection to the port is accepted. */
function acceptsConnections(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, timeout: requestTimeoutMs });
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(new Error(`${host}:${String(port)} did not accept a connection.`));
    });
    socket.once('error', reject);
  });
}

describe('compose stack', () => {
  it('Postgres answers the SSLRequest of its wire protocol', async () => {
    // Length 8, then the SSLRequest code 80877103; a Postgres server replies with one byte.
    const sslRequest = Buffer.alloc(8);
    sslRequest.writeInt32BE(8, 0);
    sslRequest.writeInt32BE(80_877_103, 4);
    const reply = await exchange(ports.postgres, sslRequest);
    expect(['S', 'N']).toContain(reply.toString('latin1', 0, 1));
  });

  it('the Temporal server accepts gRPC connections', async () => {
    await expect(acceptsConnections(ports.temporal)).resolves.toBeUndefined();
  });

  it('the Temporal UI is healthy', async () => {
    const response = await get(ports.temporalUi, '/healthz');
    expect(response.status).toBe(200);
  });

  it('the Temporal server serves the default namespace through the UI', async () => {
    // The UI forwards this call to the server over gRPC, which reads it from Postgres.
    const response = await get(ports.temporalUi, '/api/v1/namespaces/default');
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ namespaceInfo: { name: 'default' } });
  });

  it('object storage is ready', async () => {
    const response = await get(ports.s3, '/health/ready');
    expect(response.status).toBe(200);
  });

  it('object storage answers an unsigned S3 request with an S3 error', async () => {
    const response = await get(ports.s3, '/');
    expect(response.status).toBe(403);
    expect(await response.text()).toMatch(/<Error>[\s\S]*<Code>/);
  });

  it('Jaeger stores a span sent over OTLP/HTTP and returns it by trace ID', async () => {
    const traceId = randomBytes(16).toString('hex');
    const startNs = BigInt(Date.now()) * 1_000_000n;
    const span = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'crewboard-smoke' } }],
          },
          scopeSpans: [
            {
              scope: { name: 'crewboard-smoke' },
              spans: [
                {
                  traceId,
                  spanId: randomBytes(8).toString('hex'),
                  name: 'smoke',
                  kind: 1,
                  startTimeUnixNano: String(startNs),
                  endTimeUnixNano: String(startNs + 1_000_000n),
                },
              ],
            },
          ],
        },
      ],
    };
    const sent = await fetch(url(ports.otlpHttp, '/v1/traces'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(span),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    expect(sent.status).toBe(200);

    // Jaeger batches spans before storing them, so the trace appears after a short delay.
    await vi.waitFor(
      async () => {
        const found = await get(ports.jaegerUi, `/api/traces/${traceId}`);
        expect(found.status).toBe(200);
      },
      { timeout: 15_000, interval: 500 },
    );
  }, 30_000);
});
