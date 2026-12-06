import { context, trace } from '@opentelemetry/api';
import { getRPCMetadata, RPCType, setRPCMetadata } from '@opentelemetry/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { traceLogFields } from './log-fields.ts';
import { recordRequestRoute } from './request-route.ts';
import { recordSpanAttributes } from './span-attributes.ts';
import { startTelemetry, type Telemetry } from './telemetry.ts';
import { createRecordingExporter, inSpan } from './testing.ts';

let telemetry: Telemetry;

// The SDK registers itself process-wide, so this file starts it once.
beforeAll(() => {
  telemetry = startTelemetry({
    serviceName: 'crewboard-example',
    serviceVersion: '0.0.0',
    config: { otlpEndpoint: 'http://127.0.0.1:4318', environment: 'test', traceSampleRatio: 1 },
    spanExporter: createRecordingExporter().exporter,
  });
});

afterAll(async () => {
  await telemetry.shutdown();
});

describe('traceLogFields', () => {
  it('returns nothing outside a span', () => {
    expect(traceLogFields()).toEqual({});
  });

  it("returns the active span's trace and span IDs", async () => {
    await inSpan('example', () => {
      const spanContext = trace.getActiveSpan()?.spanContext();
      expect(traceLogFields()).toEqual({
        trace_id: spanContext?.traceId,
        span_id: spanContext?.spanId,
      });
      expect(traceLogFields().trace_id).toMatch(/^[0-9a-f]{32}$/);
    });
  });

  it('follows the innermost active span', async () => {
    await inSpan('outer', async () => {
      const outer = traceLogFields();
      await inSpan('inner', () => {
        const inner = traceLogFields();
        expect(inner.trace_id).toBe(outer.trace_id);
        expect(inner.span_id).not.toBe(outer.span_id);
      });
    });
  });

  it('returns IDs for a span the sampler left out, so its lines still match other processes', () => {
    const unsampled = trace.setSpanContext(context.active(), {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: 0,
    });
    context.with(unsampled, () => {
      expect(traceLogFields()).toEqual({
        trace_id: '0af7651916cd43dd8448eb211c80319c',
        span_id: 'b7ad6b7169203331',
      });
    });
  });
});

describe('recordRequestRoute', () => {
  it("sets the route on the current HTTP request's metadata", () => {
    const span = trace.getTracer('example').startSpan('GET');
    const requestContext = setRPCMetadata(trace.setSpan(context.active(), span), {
      type: RPCType.HTTP,
      span,
    });
    context.with(requestContext, () => {
      recordRequestRoute('/tickets/:id');
      expect(getRPCMetadata(context.active())).toMatchObject({ route: '/tickets/:id' });
    });
    span.end();
  });

  it('does nothing outside a traced HTTP request', () => {
    expect(() => {
      recordRequestRoute('/tickets/:id');
    }).not.toThrow();
    expect(getRPCMetadata(context.active())).toBeUndefined();
  });
});

describe('recordSpanAttributes', () => {
  it('does nothing outside a span', () => {
    expect(() => {
      recordSpanAttributes({ 'crewboard.idempotency.outcome': 'replayed' });
    }).not.toThrow();
  });

  it('sets the attributes on the active span', async () => {
    await inSpan('example', () => {
      const span = trace.getActiveSpan();
      expect(span).toBeDefined();
      const setAttributes = span === undefined ? undefined : vi.spyOn(span, 'setAttributes');
      recordSpanAttributes({ 'crewboard.idempotency.outcome': 'replayed' });
      expect(setAttributes).toHaveBeenCalledWith({ 'crewboard.idempotency.outcome': 'replayed' });
    });
  });
});
