import { trace } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { beforeAll, describe, expect, it } from 'vitest';
import { currentTraceCarrier, inRemoteTrace, type TraceCarrier } from './remote-trace.ts';
import { startTelemetry } from './telemetry.ts';
import { createRecordingExporter, inSpan } from './testing.ts';

const remoteTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const remoteSpanId = '00f067aa0ba902b7';
const sent = { traceparent: `00-${remoteTraceId}-${remoteSpanId}-01` };

let spans: readonly ReadableSpan[] = [];
let outside: TraceCarrier | undefined;
let inside: TraceCarrier | undefined;

function spanNamed(name: string): ReadableSpan {
  const found = spans.find((span) => span.name === name);
  if (found === undefined) {
    throw new Error(`No span named ${name} was exported.`);
  }
  return found;
}

const startChild = (name: string) => () => {
  trace.getTracer('example').startSpan(name).end();
};

// The SDK registers itself process-wide and exports in batches, so this file starts it once and
// shuts it down to flush what was recorded.
beforeAll(async () => {
  const recording = createRecordingExporter();
  const telemetry = startTelemetry({
    serviceName: 'crewboard-example',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: recording.exporter,
  });
  outside = currentTraceCarrier();
  await inSpan('request', () => {
    inside = currentTraceCarrier();
    inRemoteTrace(sent, startChild('joined'));
    inRemoteTrace({}, startChild('without a carrier'));
    inRemoteTrace({ traceparent: 'not-a-traceparent' }, startChild('with an invalid carrier'));
    inRemoteTrace({ traceparent: 7 }, startChild('with a number'));
  });
  await telemetry.shutdown();
  spans = recording.spans();
});

describe('inRemoteTrace', () => {
  it('makes spans children of the span the carrier names', () => {
    const joined = spanNamed('joined');
    expect(joined.spanContext().traceId).toBe(remoteTraceId);
    expect(joined.parentSpanContext?.spanId).toBe(remoteSpanId);
  });

  it.each(['without a carrier', 'with an invalid carrier', 'with a number'])(
    'stays in the active trace %s',
    (name) => {
      expect(spanNamed(name).parentSpanContext?.spanId).toBe(
        spanNamed('request').spanContext().spanId,
      );
    },
  );
});

describe('currentTraceCarrier', () => {
  it('names the active span, and nothing outside one', () => {
    const { traceId, spanId } = spanNamed('request').spanContext();
    expect(inside).toEqual({ traceparent: `00-${traceId}-${spanId}-01` });
    expect(outside).toEqual({});
  });
});
