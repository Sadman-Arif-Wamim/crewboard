import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, pingDatabase } from '@crewboard/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newCapabilityKey } from './capability-key-cli.ts';
import { buildServer } from './server.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from './auth/unavailable.ts';

// Runs against the Compose stack. CI sets both URLs to the stack's placeholder credentials:
// CREWBOARD_DATABASE_URL for crewboard_app, CREWBOARD_MIGRATION_DATABASE_URL for the superuser.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
}

/** A repositories folder of the tests' own, empty and removed afterwards. */
let reposDir: string;

beforeAll(async () => {
  reposDir = await mkdtemp(join(tmpdir(), 'crewboard-server-repos-'));
});

afterAll(async () => {
  await rm(reposDir, { recursive: true, force: true });
});

/** Made anew on every run: no key is ever committed, not even a fake one. */
const capabilityKey = newCapabilityKey();

/**
 * What every spawned server needs to start: where passkeys are used, as local placeholders, a key
 * to sign capability tokens with (ADR 0011), and a repositories folder it can read (ADR 0028).
 */
function requiredEnvironment(): Record<string, string> {
  return {
    CREWBOARD_CAPABILITY_PRIVATE_KEY: capabilityKey,
    CREWBOARD_WEBAUTHN_RP_ID: 'localhost',
    CREWBOARD_ALLOWED_ORIGINS: 'http://localhost:5173',
    CREWBOARD_REPOS_DIR: reposDir,
  };
}

const mainPath = fileURLToPath(new URL('./main.ts', import.meta.url));
// Every spawned server listens on port 0, a free port the operating system picks, and the test
// reads it back from Fastify's "Server listening at" line. A fixed port could collide with the
// Compose stack's own server on 8080, or with anything else on the machine.
const anyFreePort = '0';

/** The URL the server logged once it was listening. */
function listeningUrl(output: string): string {
  const url = /Server listening at (http:\/\/[^\s"]+)/.exec(output)?.[1];
  if (url === undefined) {
    throw new Error(`The server never logged where it listens. Output:\n${output}`);
  }
  return url;
}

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
      { logLevel: 'silent', requestTimeoutMs: 10_000 },
      {
        checkDatabase: (signal) => pingDatabase(pool, signal),
        auth: unavailableAuthDeps(),
        feed: unavailableFeedDeps(),
        projects: unavailableProjectDeps(),
        runners: unavailableRunnerDeps(),
        stageJobs: unavailableStageJobDeps(),
        tickets: unavailableTicketDeps(),
      },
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
        ...requiredEnvironment(),
        CREWBOARD_DATABASE_URL: databaseUrl,
        CREWBOARD_PORT: anyFreePort,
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
      const ready = await fetch(`${listeningUrl(output)}/readyz`, {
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
        ...requiredEnvironment(),
        CREWBOARD_DATABASE_URL: superuserUrl,
        CREWBOARD_PORT: anyFreePort,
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

  it('refuses to start without a key to sign capability tokens with', async () => {
    const environment = requiredEnvironment();
    delete environment['CREWBOARD_CAPABILITY_PRIVATE_KEY'];
    const child = spawn(process.execPath, [mainPath], {
      env: {
        PATH: process.env['PATH'],
        ...environment,
        CREWBOARD_DATABASE_URL: databaseUrl,
        CREWBOARD_PORT: anyFreePort,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (chunk: Buffer) => {
      output += chunk.toString('utf8');
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const code = await new Promise<number | null>((resolve) => {
      child.once('close', resolve);
    });

    expect(code).toBe(1);
    expect(output).toContain('CREWBOARD_CAPABILITY_PRIVATE_KEY: Expected an Ed25519 private key');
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
        ...requiredEnvironment(),
        CREWBOARD_DATABASE_URL: unreachableUrl.href,
        CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: '2000',
        CREWBOARD_PORT: anyFreePort,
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
        ...requiredEnvironment(),
        CREWBOARD_DATABASE_URL: databaseUrl,
        CREWBOARD_PORT: anyFreePort,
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
      const base = listeningUrl(output);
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
    // An unknown caller's trace is linked, never continued (ADR 0041).
    const requestTraceId = String(requestLines[0]?.['trace_id']);
    expect(requestTraceId).toMatch(/^[0-9a-f]{32}$/);
    expect(requestTraceId).not.toBe(readyTraceId);
    for (const line of requestLines) {
      expect(line).toMatchObject({
        trace_id: requestTraceId,
        span_id: expect.any(String) as unknown,
      });
    }

    // Jaeger's OTLP-format API returns attributes under the names the server sent. Its v1
    // /api/traces converts spans to the legacy Jaeger model and renames some, such as
    // http.response.status_code to http.status_code.
    const traceUrl = (traceId: string): string =>
      `http://127.0.0.1:${jaegerUiPort}/api/v3/traces/${traceId}`;
    const spans = await vi.waitFor(
      async () => {
        const found = await fetch(traceUrl(requestTraceId), { signal: AbortSignal.timeout(5_000) });
        expect(found.status).toBe(200);
        const exported = otlpSpans(await found.json());
        expect(exported.map((span) => span.name)).toContain('GET /readyz');
        return exported;
      },
      { timeout: 15_000, interval: 500 },
    );

    const requestSpan = spans.find((span) => span.name === 'GET /readyz');
    const requestAttributes = requestSpan?.attributes ?? {};
    expect(
      requestAttributes,
      // So a failure shows exactly what Jaeger returned.
      `GET /readyz span attributes: ${JSON.stringify(requestAttributes)}`,
    ).toMatchObject({
      'http.route': '/readyz',
      'url.path': '/readyz',
      'http.response.status_code': 200,
    });
    expect(requestSpan?.linkedTraceIds).toEqual([readyTraceId]);
    const databaseSpans = spans.filter(
      (span) => span.attributes['db.system.name'] === 'postgresql',
    );
    expect(databaseSpans.map((span) => span.attributes['db.query.text'])).toContain('SELECT 1');

    for (const span of spans) {
      const peerKeys = Object.keys(span.attributes).filter((key) =>
        key.startsWith('network.peer.'),
      );
      expect(peerKeys, `${span.name} carries peer attributes`).toEqual([]);
    }

    const resource = requestSpan?.resource ?? {};
    expect(resource, `resource attributes: ${JSON.stringify(resource)}`).toMatchObject({
      'service.name': 'crewboard-server',
      'service.version': '0.0.0',
      'deployment.environment.name': 'integration-test',
    });
    expect(resource).not.toHaveProperty('host.name');

    const everything = JSON.stringify(spans);
    expect(everything).not.toContain('example-token');
    expect(everything).not.toContain('example-agent');
    expect(everything).not.toContain('example-leaky-host');

    // Both traces were flushed in the same shutdown, so the first one's arrival means the second
    // would have arrived too, had it been recorded. Whatever status Jaeger gives an unknown
    // trace, it must hold no spans.
    const healthTrace = await fetch(traceUrl(healthTraceId), {
      signal: AbortSignal.timeout(5_000),
    });
    const healthSpans = healthTrace.ok ? otlpSpans(await healthTrace.json()) : [];
    expect(healthSpans.map((span) => span.name)).toEqual([]);
  }, 60_000);
});

/** A span from Jaeger's OTLP-format API, with attributes decoded to plain values. */
interface ExportedSpan {
  readonly name: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly linkedTraceIds: readonly unknown[];
  /** The attributes of the resource that sent the span. */
  readonly resource: Readonly<Record<string, unknown>>;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Decodes an OTLP JSON AnyValue. Int64 values arrive as strings in OTLP JSON. */
function anyValue(value: unknown): unknown {
  if (!isRecord(value)) {
    return undefined;
  }
  if ('stringValue' in value) {
    return value['stringValue'];
  }
  if ('intValue' in value) {
    return Number(value['intValue']);
  }
  if ('doubleValue' in value) {
    return Number(value['doubleValue']);
  }
  if ('boolValue' in value) {
    return value['boolValue'];
  }
  if ('arrayValue' in value) {
    const array = value['arrayValue'];
    return asArray(isRecord(array) ? array['values'] : undefined).map(anyValue);
  }
  return value;
}

function attributesOf(owner: unknown): Record<string, unknown> {
  const entries = asArray(isRecord(owner) ? owner['attributes'] : undefined).flatMap((entry) =>
    isRecord(entry) && typeof entry['key'] === 'string'
      ? [[entry['key'], anyValue(entry['value'])] as const]
      : [],
  );
  return Object.fromEntries(entries);
}

/** Reads the spans out of a `{"result": TracesData}` body from /api/v3/traces/{traceId}. */
function otlpSpans(body: unknown): readonly ExportedSpan[] {
  const result = isRecord(body) ? body['result'] : undefined;
  return asArray(isRecord(result) ? result['resourceSpans'] : undefined).flatMap(
    (resourceSpans) => {
      if (!isRecord(resourceSpans)) {
        return [];
      }
      const resource = attributesOf(resourceSpans['resource']);
      return asArray(resourceSpans['scopeSpans']).flatMap((scopeSpans) =>
        asArray(isRecord(scopeSpans) ? scopeSpans['spans'] : undefined).flatMap((span) =>
          isRecord(span) && typeof span['name'] === 'string'
            ? [
                {
                  name: span['name'],
                  attributes: attributesOf(span),
                  linkedTraceIds: asArray(span['links']).map((link) =>
                    isRecord(link) ? link['traceId'] : undefined,
                  ),
                  resource,
                },
              ]
            : [],
        ),
      );
    },
  );
}
