// The simulated agent works a ticket through the endpoint over a real socket, with telemetry
// running: every call it makes belongs to the trace its session was given, and no span holds its
// token.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { anAgentRun } from '@crewboard/app/testing';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { playSession } from '@crewboard/sim/testing';
import { createUseCaseTracer, startTelemetry, type Telemetry } from '@crewboard/telemetry';
import { createRecordingExporter, type RecordingExporter } from '@crewboard/telemetry/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';

const runTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';

let telemetry: Telemetry;
let recording: RecordingExporter;

// The SDK registers itself process-wide, so this file starts it once, before node:http is used.
beforeAll(() => {
  recording = createRecordingExporter();
  telemetry = startTelemetry({
    serviceName: 'crewboard-server',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: recording.exporter,
  });
  createRequire(import.meta.url)('node:http');
});

afterAll(async () => {
  await telemetry.shutdown();
});

it('records an agent’s calls in the trace of its run', async () => {
  const { anAgentEndpoint } = await import('../test-support/agent-endpoint.ts');
  const { currentTraceId } = await import('../http/trace-id.ts');
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const random = createSeededRandom(31);
  const ids = createSeededIdGenerator(clock, random);
  const run = await anAgentRun({ clock, ids });
  const endpoint = await anAgentEndpoint({
    clock,
    random,
    ids,
    tracer: createUseCaseTracer(),
    run,
    traceId: currentTraceId,
  });
  try {
    const address = await endpoint.server.listen({ host: '127.0.0.1', port: 0 });
    const played = await playSession({
      prompt: 'script: work-ticket',
      cwd: join('/', 'workspace', 'example'),
      mcpServers: [
        {
          type: 'http',
          name: 'crewboard',
          url: `${address}${endpoint.path}`,
          headers: [{ name: 'Authorization', value: `Bearer ${endpoint.token}` }],
        },
      ],
      meta: { traceparent: `00-${runTraceId}-00f067aa0ba902b7-01` },
    });
    expect(played.stopReason).toBe('end_turn');
  } finally {
    await endpoint.close();
  }
  await telemetry.shutdown();

  expect(endpoint.decisions()).toEqual([
    ['get_ticket', null],
    ['list_dependencies', null],
    ['post_progress', null],
    ['attach_artifact', null],
    ['request_review', null],
  ]);
  expect(new Set(run.tools.events.map((event) => event.traceId))).toEqual(new Set([runTraceId]));
  const spans = recording.spans();
  expect(spans.length).toBeGreaterThan(0);
  const toolSpans = spans.filter((span) => span.name === 'mcp.tool');
  expect(toolSpans.map((span) => span.attributes['crewboard.tool'])).toEqual(
    endpoint.decisions().map(([tool]) => tool),
  );
  for (const span of toolSpans) {
    expect(span.spanContext().traceId).toBe(runTraceId);
    expect(span.attributes['crewboard.run.id']).toEqual(expect.any(String));
  }
  const attributes = JSON.stringify(
    spans.map((span) => [span.name, span.attributes, span.events, span.status]),
  );
  expect(attributes).toContain('/mcp');
  expect(attributes).not.toContain(endpoint.token.split('.')[2]);
});
