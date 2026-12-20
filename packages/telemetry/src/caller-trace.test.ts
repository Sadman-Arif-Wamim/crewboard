import type { createServer, Server } from 'node:http';
import { createRequire } from 'node:module';
import { context, trace } from '@opentelemetry/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inCallerTrace } from './caller-trace.ts';
import { startTelemetry, type Telemetry } from './telemetry.ts';
import { createRecordingExporter, type RecordingExporter } from './testing.ts';

const callerTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const callerSpanId = '00f067aa0ba902b7';
const traceparent = `00-${callerTraceId}-${callerSpanId}-01`;

let telemetry: Telemetry;
let recording: RecordingExporter;
let server: Server;
let baseUrl: string;
const workTraces: (string | undefined)[] = [];

beforeAll(async () => {
  recording = createRecordingExporter();
  telemetry = startTelemetry({
    serviceName: 'example',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: recording.exporter,
  });
  // Required after telemetry starts, so the instrumentation patches it.
  const http = createRequire(import.meta.url)('node:http') as { createServer: typeof createServer };
  server = http.createServer((request, response) => {
    const work = () => {
      workTraces.push(trace.getSpan(context.active())?.spanContext().traceId);
      return Promise.resolve();
    };
    // `/runner` stands for an authenticated runner's route.
    const done = request.url === '/runner' ? inCallerTrace(request, work) : work();
    void done.then(() => response.end(request.headers['traceparent'] ?? 'none'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${String(typeof address === 'object' ? address?.port : 0)}`;
});

afterAll(async () => {
  server.close();
  await telemetry.shutdown();
});

async function call(path: string, headers: Record<string, string>) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  await response.text();
}

describe('a caller’s trace context', () => {
  it('is linked, not continued, unless the caller is a runner', async () => {
    await call('/other', { traceparent });
    await call('/runner', { traceparent });
    await call('/runner', { traceparent: 'not-a-traceparent' });
    await telemetry.shutdown();

    const spans = recording.spans();
    const requests = spans.filter((span) => span.name !== 'runner.request');
    expect(requests).toHaveLength(3);
    for (const span of requests) {
      expect(span.spanContext().traceId).not.toBe(callerTraceId);
      expect(span.parentSpanContext).toBeUndefined();
    }
    expect(requests.map((span) => span.links.map((link) => link.context.spanId))).toEqual([
      [callerSpanId],
      [callerSpanId],
      [],
    ]);

    const [runner, ...others] = spans.filter((span) => span.name === 'runner.request');
    expect(others).toEqual([]);
    expect(runner?.spanContext().traceId).toBe(callerTraceId);
    expect(runner?.parentSpanContext?.spanId).toBe(callerSpanId);
    expect(runner?.links.map((link) => link.context.spanId)).toEqual([
      requests[1]?.spanContext().spanId,
    ]);
    expect(workTraces).toEqual([
      requests[0]?.spanContext().traceId,
      callerTraceId,
      requests[2]?.spanContext().traceId,
    ]);
  });
});
