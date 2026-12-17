import { Writable } from 'node:stream';
import { startTelemetry, type Telemetry } from '@crewboard/telemetry';
import { createRecordingExporter, inTracedRequest } from '@crewboard/telemetry/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from './server.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from './auth/unavailable.ts';

let telemetry: Telemetry;

// The SDK registers itself process-wide, so this file starts it once.
beforeAll(() => {
  telemetry = startTelemetry({
    serviceName: 'crewboard-server',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: createRecordingExporter().exporter,
  });
});

afterAll(async () => {
  await telemetry.shutdown();
});

function aLogCollector() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line !== '') {
          // Safe: pino writes exactly one JSON object per line.
          lines.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      done();
    },
  });
  return { stream, lines };
}

describe('server telemetry', () => {
  it("writes the request's trace and span IDs on every line logged for it", async () => {
    const logs = aLogCollector();
    const server = await buildServer(
      { logLevel: 'info', requestTimeoutMs: 10_000, logStream: logs.stream },
      {
        checkDatabase: () => Promise.reject(new Error('example outage')),
        auth: unavailableAuthDeps(),
        feed: unavailableFeedDeps(),
        projects: unavailableProjectDeps(),
        runners: unavailableRunnerDeps(),
        stageJobs: unavailableStageJobDeps(),
        tickets: unavailableTicketDeps(),
      },
    );
    try {
      const request = await inTracedRequest(() => server.inject({ method: 'GET', url: '/readyz' }));

      expect(request.result.statusCode).toBe(503);
      const requestLines = logs.lines.filter((line) => line['request_id'] !== undefined);
      expect(requestLines.map((line) => line['msg'])).toEqual([
        'incoming request',
        'database is not reachable',
        'request completed',
      ]);
      for (const line of requestLines) {
        expect(line).toMatchObject({ trace_id: request.traceId, span_id: request.spanId });
      }
    } finally {
      await server.close();
    }
  });

  it('writes no trace fields on lines logged outside a request', async () => {
    const logs = aLogCollector();
    const server = await buildServer(
      { logLevel: 'info', requestTimeoutMs: 10_000, logStream: logs.stream },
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
    try {
      server.log.info('outside any request');
      expect(logs.lines.at(-1)).not.toHaveProperty('trace_id');
      expect(logs.lines.at(-1)).not.toHaveProperty('span_id');
    } finally {
      await server.close();
    }
  });

  it('names the request span after the route template, not the URL', async () => {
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
    try {
      const request = await inTracedRequest(() =>
        server.inject({ method: 'GET', url: '/readyz?token=example-token' }),
      );
      expect(request.route).toBe('/readyz');
    } finally {
      await server.close();
    }
  });

  it('records no route for a request that matches none', async () => {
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
    try {
      const request = await inTracedRequest(() =>
        server.inject({ method: 'GET', url: '/no-such-route' }),
      );
      expect(request.result.statusCode).toBe(404);
      expect(request.route).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});
