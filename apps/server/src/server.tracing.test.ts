import { createRequire } from 'node:module';
import { startTelemetry, type Telemetry } from '@crewboard/telemetry';
import { createRecordingExporter, type RecordingExporter } from '@crewboard/telemetry/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from './auth/unavailable.ts';

let telemetry: Telemetry;
let recording: RecordingExporter;

// The SDK registers itself process-wide, so this file starts it once. Requiring node:http after
// it starts lets the HTTP instrumentation patch the server, even if Fastify loaded http earlier.
beforeAll(() => {
  recording = createRecordingExporter();
  telemetry = startTelemetry({
    serviceName: 'crewboard-server',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    untracedPaths: ['/healthz'],
    spanExporter: recording.exporter,
  });
  createRequire(import.meta.url)('node:http');
});

afterAll(async () => {
  await telemetry.shutdown();
});

describe('request tracing over a real socket', () => {
  it('exports the request span with its route and status code, and leaves /healthz untraced', async () => {
    const { buildServer } = await import('./server.ts');
    const server = await buildServer(
      { logLevel: 'silent', requestTimeoutMs: 10_000 },
      {
        checkDatabase: () => Promise.resolve(),
        auth: unavailableAuthDeps(),
        feed: unavailableFeedDeps(),
        projects: unavailableProjectDeps(),
        runners: unavailableRunnerDeps(),
        stageJobs: unavailableStageJobDeps(),
        tickets: unavailableTicketDeps(),
      },
    );
    await server.listen({ host: '127.0.0.1', port: 0 });
    const address = server.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const ready = await fetch(`http://127.0.0.1:${String(port)}/readyz?token=example-token`, {
        signal: AbortSignal.timeout(5_000),
      });
      await ready.text();
      const health = await fetch(`http://127.0.0.1:${String(port)}/healthz`, {
        signal: AbortSignal.timeout(5_000),
      });
      await health.text();
    } finally {
      await server.close();
    }
    await telemetry.shutdown();

    const spans = recording.spans();
    expect(spans.map((span) => span.name)).toEqual(['GET /readyz']);
    expect(spans[0]?.attributes).toMatchObject({
      'http.request.method': 'GET',
      'http.route': '/readyz',
      'url.path': '/readyz',
      'http.response.status_code': 200,
    });
    expect(JSON.stringify(spans[0]?.attributes)).not.toContain('example-token');
    expect(
      Object.keys(spans[0]?.attributes ?? {}).filter((key) => key.startsWith('network.peer.')),
    ).toEqual([]);
  });
});
