import { context, trace, TraceFlags } from '@opentelemetry/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTelemetry, type Telemetry } from './telemetry.ts';
import { createRecordingExporter } from './testing.ts';

let telemetry: Telemetry;

// The SDK registers itself process-wide, so this file starts it once, recording no new traces.
beforeAll(() => {
  telemetry = startTelemetry({
    serviceName: 'crewboard-example',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 0 },
    spanExporter: createRecordingExporter().exporter,
  });
});

afterAll(async () => {
  await telemetry.shutdown();
});

function remoteParent(traceFlags: TraceFlags) {
  return trace.setSpanContext(context.active(), {
    traceId: '0af7651916cd43dd8448eb211c80319c',
    spanId: 'b7ad6b7169203331',
    traceFlags,
    isRemote: true,
  });
}

describe('sampling', () => {
  it('applies the ratio to new traces', () => {
    const span = trace.getTracer('example').startSpan('new trace');
    expect(span.isRecording()).toBe(false);
    span.end();
  });

  it('records a span whose caller sampled the trace, whatever the ratio', () => {
    const span = trace
      .getTracer('example')
      .startSpan('continued trace', {}, remoteParent(TraceFlags.SAMPLED));
    expect(span.isRecording()).toBe(true);
    expect(span.spanContext().traceId).toBe('0af7651916cd43dd8448eb211c80319c');
    span.end();
  });

  it('leaves out a span whose caller did not sample the trace', () => {
    const span = trace
      .getTracer('example')
      .startSpan('continued trace', {}, remoteParent(TraceFlags.NONE));
    expect(span.isRecording()).toBe(false);
    span.end();
  });
});
