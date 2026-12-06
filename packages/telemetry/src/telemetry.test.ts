import { context, propagation, trace } from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TelemetryConfig } from './config.ts';
import { isUntracedRequest, startTelemetry } from './telemetry.ts';
import { createRecordingExporter } from './testing.ts';

const config: TelemetryConfig = {
  otlpEndpoint: 'http://127.0.0.1:4318',
  environment: 'example-environment',
  traceSampleRatio: 1,
};

afterEach(() => {
  vi.unstubAllEnvs();
});

// The SDK registers itself process-wide, so this file starts it exactly once.
describe('startTelemetry', () => {
  it('ignores OTEL_* variables that would add resource data, propagators or another sampler', async () => {
    vi.stubEnv('OTEL_NODE_RESOURCE_DETECTORS', 'all');
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'host.name=example-leaky-host,enduser.id=example-user');
    vi.stubEnv('OTEL_SERVICE_NAME', 'example-other-service');
    vi.stubEnv('OTEL_PROPAGATORS', 'b3,jaeger,baggage');
    vi.stubEnv('OTEL_TRACES_SAMPLER', 'always_off');
    vi.stubEnv('OTEL_SEMCONV_STABILITY_OPT_IN', 'http/dup,database/dup');

    const recording = createRecordingExporter();
    const telemetry = startTelemetry({
      serviceName: 'crewboard-example',
      serviceVersion: '1.2.3',
      config,
      spanExporter: recording.exporter,
    });

    const carrier: Record<string, string> = {};
    trace.getTracer('example').startActiveSpan('example span', (span) => {
      span.setAttribute('url.full', 'http://api.example.com/tickets?token=example-token');
      propagation.inject(context.active(), carrier);
      span.end();
    });
    await telemetry.shutdown();

    const [exported] = recording.spans();
    expect(exported?.name).toBe('example span');
    expect(exported?.resource.attributes).toEqual({
      'service.name': 'crewboard-example',
      'service.version': '1.2.3',
      'deployment.environment.name': 'example-environment',
    });
    expect(Object.keys(carrier)).toEqual(['traceparent']);
    expect(exported?.attributes).toEqual({ 'url.full': 'http://api.example.com/tickets' });
  });
});

describe('isUntracedRequest', () => {
  const untraced: ReadonlySet<string> = new Set(['/healthz']);

  it('matches an untraced path, with or without a query string', () => {
    expect(isUntracedRequest(untraced, '/healthz')).toBe(true);
    expect(isUntracedRequest(untraced, '/healthz?probe=1')).toBe(true);
  });

  it('traces every other path', () => {
    expect(isUntracedRequest(untraced, '/readyz')).toBe(false);
    expect(isUntracedRequest(untraced, '/healthz/extra')).toBe(false);
    expect(isUntracedRequest(untraced, '/healthzz')).toBe(false);
    expect(isUntracedRequest(untraced, undefined)).toBe(false);
  });
});
