import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createPool, pingDatabase } from '@crewboard/db';
import { describe, expect, it, vi } from 'vitest';
import { buildServer } from './server.ts';

// Runs against the Compose stack. CI sets both URLs to the stack's placeholder credentials:
// CREWBOARD_DATABASE_URL for crewboard_app, CREWBOARD_MIGRATION_DATABASE_URL for the superuser.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
}

const mainPath = fileURLToPath(new URL('./main.ts', import.meta.url));
const testPort = 18_080;

// Jaeger from the same Compose stack; the same CREWBOARD_* variables as compose.yaml move it.
const jaegerUiPort = process.env['CREWBOARD_JAEGER_UI_PORT'] ?? '16686';
const otlpHttpPort = process.env['CREWBOARD_OTLP_HTTP_PORT'] ?? '4318';

interface Exit {
  readonly code: number | null;
  readonly output: string;
}

describe('server against real Postgres', () => {
  it('is ready when the database is reachable', async () => {
    const pool = createPool({
      connectionString: databaseUrl,
      applicationName: 'crewboard-server-test',
      onIdleConnectionError: () => undefined,
    });
    const server = await buildServer(
      { logLevel: 'silent' },
      { checkDatabase: (signal) => pingDatabase(pool, signal) },
    );
    try {
      const response = await server.inject({ method: 'GET', url: '/readyz' });
      expect(response.statusCode).toBe(200);
    } finally {
      await server.close();
      await pool.end();
    }
  });

  it('starts, serves requests, and stops cleanly on SIGTERM', async () => {
    const child = spawn(process.execPath, [mainPath], {
      env: {
        PATH: process.env['PATH'],
        CREWBOARD_DATABASE_URL: databaseUrl,
        CREWBOARD_PORT: String(testPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const listening = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`The server did not start. Output:\n${output}`));
      }, 15_000);
      const onData = (chunk: Buffer): void => {
        output += chunk.toString('utf8');
        if (output.includes('Server listening')) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
    });
    const exited = new Promise<Exit>((resolve) => {
      child.once('exit', (code) => {
        resolve({ code, output });
      });
    });

    try {
      await listening;
      const ready = await fetch(`http://127.0.0.1:${String(testPort)}/readyz`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(ready.status).toBe(200);

      child.kill('SIGTERM');
      const exit = await exited;
      expect(exit.code).toBe(0);
      expect(exit.output).toContain('shutting down');
      expect(exit.output).toContain('server stopped');
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);

  it('refuses to start when connected as a superuser', async () => {
    const child = spawn(process.execPath, [mainPath], {
      env: {
        PATH: process.env['PATH'],
        CREWBOARD_DATABASE_URL: superuserUrl,
        CREWBOARD_PORT: String(testPort + 1),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once('exit', resolve);
    });

    expect(code).toBe(1);
    expect(output).toContain('is a superuser');
    expect(output).toContain('Connect as the crewboard_app role instead.');
    expect(output).not.toContain('Server listening');
  }, 30_000);

  it('retries an unreachable database, then exits after the startup timeout', async () => {
    // Nothing listens on port 1, so every attempt fails at once.
    const unreachableUrl = new URL(databaseUrl);
    unreachableUrl.port = '1';
    const startedAtMs = Date.now();
    const child = spawn(process.execPath, [mainPath], {
      env: {
        PATH: process.env['PATH'],
        CREWBOARD_DATABASE_URL: unreachableUrl.href,
        CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '2000',
        CREWBOARD_PORT: String(testPort + 2),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once('exit', resolve);
    });

    expect(code).toBe(1);
    expect(output.match(/not reachable yet; retrying/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(output).toContain('refusing to start');
    expect(output).not.toContain('Server listening');
    expect(Date.now() - startedAtMs).toBeLessThan(15_000);
    expect(output).not.toContain('dev-only-app-password');
  }, 30_000);

  it('traces /readyz to Jaeger with a database span, and leaves /healthz untraced', async () => {
    const readyTraceId = randomBytes(16).toString('hex');
    const healthTraceId = randomBytes(16).toString('hex');
    const traceparent = (traceId: string): string =>
      `00-${traceId}-${randomBytes(8).toString('hex')}-01`;

    const child = spawn(process.execPath, [mainPath], {
      env: {
        PATH: process.env['PATH'],
        CREWBOARD_DATABASE_URL: databaseUrl,
        CREWBOARD_PORT: String(testPort + 3),
        CREWBOARD_OTLP_ENDPOINT: `http://127.0.0.1:${otlpHttpPort}`,
        CREWBOARD_ENVIRONMENT: 'integration-test',
        // Must not bring back the resource data crewboard leaves out of spans.
        OTEL_NODE_RESOURCE_DETECTORS: 'all',
        OTEL_RESOURCE_ATTRIBUTES: 'host.name=example-leaky-host',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const listening = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`The server did not start. Output:\n${output}`));
      }, 15_000);
      const onData = (chunk: Buffer): void => {
        output += chunk.toString('utf8');
        if (output.includes('Server listening')) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', resolve);
    });

    let requestId: string | null = null;
    try {
      await listening;
      const base = `http://127.0.0.1:${String(testPort + 3)}`;
      const ready = await fetch(`${base}/readyz?token=example-token`, {
        headers: { traceparent: traceparent(readyTraceId), 'user-agent': 'example-agent/1.0' },
        signal: AbortSignal.timeout(5_000),
      });
      expect(ready.status).toBe(200);
      requestId = ready.headers.get('x-request-id');
      const health = await fetch(`${base}/healthz`, {
        headers: { traceparent: traceparent(healthTraceId) },
        signal: AbortSignal.timeout(5_000),
      });
      expect(health.status).toBe(200);

      // Shutting down flushes the spans still buffered.
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
    } finally {
      child.kill('SIGKILL');
    }

    expect(requestId).not.toBeNull();
    const requestLines = output
      .split('\n')
      .filter((line) => line.startsWith('{'))
      // Safe: pino writes exactly one JSON object per line.
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line['request_id'] === requestId);
    expect(requestLines.length).toBeGreaterThanOrEqual(2);
    for (const line of requestLines) {
      expect(line).toMatchObject({
        trace_id: readyTraceId,
        span_id: expect.any(String) as unknown,
      });
    }

    const trace = await vi.waitFor(
      async () => {
        const found = await fetch(`http://127.0.0.1:${jaegerUiPort}/api/traces/${readyTraceId}`, {
          signal: AbortSignal.timeout(5_000),
        });
        expect(found.status).toBe(200);
        // Safe: the shape is checked by the assertions that follow.
        return (await found.json()) as JaegerTraces;
      },
      { timeout: 15_000, interval: 500 },
    );
    const [found] = trace.data;
    const spans = found?.spans ?? [];
    const tagsOf = (span: JaegerSpan): Record<string, unknown> =>
      Object.fromEntries(span.tags.map((tag) => [tag.key, tag.value]));

    const requestSpan = spans.find((span) => span.operationName === 'GET /readyz');
    expect(
      requestSpan,
      `no GET /readyz span; operations: ${JSON.stringify(spans.map((span) => span.operationName))}`,
    ).toBeDefined();
    const requestTags = requestSpan === undefined ? [] : requestSpan.tags;
    expect(
      Object.fromEntries(requestTags.map((tag) => [tag.key, tag.value])),
      // Keys, Jaeger's value types and values, so a failure shows what Jaeger actually returned.
      `GET /readyz span tags: ${JSON.stringify(requestTags.map(({ key, type, value }) => ({ key, type, value })))}`,
    ).toMatchObject({
      'http.route': '/readyz',
      'url.path': '/readyz',
      'http.response.status_code': 200,
    });
    const databaseSpans = spans.filter((span) => tagsOf(span)['db.system.name'] === 'postgresql');
    expect(databaseSpans.map((span) => tagsOf(span)['db.query.text'])).toContain('SELECT 1');

    const serverProcess = found?.processes[requestSpan?.processID ?? ''];
    expect(serverProcess?.serviceName).toBe('crewboard-server');
    const resource = Object.fromEntries(
      (serverProcess?.tags ?? []).map((tag) => [tag.key, tag.value]),
    );
    expect(resource).toMatchObject({
      'service.version': '0.0.0',
      'deployment.environment.name': 'integration-test',
    });
    expect(resource).not.toHaveProperty('host.name');

    const everything = JSON.stringify(trace);
    expect(everything).not.toContain('example-token');
    expect(everything).not.toContain('example-agent');
    expect(everything).not.toContain('example-leaky-host');

    // Both traces were flushed in the same shutdown, so the first one's arrival means the second
    // would have arrived too, had it been recorded.
    const healthTrace = await fetch(
      `http://127.0.0.1:${jaegerUiPort}/api/traces/${healthTraceId}`,
      { signal: AbortSignal.timeout(5_000) },
    );
    expect(healthTrace.status).toBe(404);
  }, 60_000);
});

interface JaegerTag {
  readonly key: string;
  /** Such as `string` or `int64`. */
  readonly type?: string;
  readonly value: unknown;
}

interface JaegerSpan {
  readonly operationName: string;
  readonly tags: readonly JaegerTag[];
  readonly processID: string;
}

interface JaegerTraces {
  readonly data: readonly {
    readonly spans: readonly JaegerSpan[];
    readonly processes: Readonly<
      Record<string, { readonly serviceName: string; readonly tags: readonly JaegerTag[] }>
    >;
  }[];
}
