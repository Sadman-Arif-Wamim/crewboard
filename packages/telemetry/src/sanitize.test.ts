import { SpanKind, SpanStatusCode, TraceFlags } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';
import { createRecordingExporter } from './testing.ts';
import { sanitizeAttributes, sanitizingExporter } from './sanitize.ts';

describe('sanitizeAttributes', () => {
  it('keeps attributes that carry no sensitive data', () => {
    const attributes = {
      'http.request.method': 'GET',
      'http.route': '/readyz',
      'http.response.status_code': 200,
      'url.path': '/readyz',
      'db.system.name': 'postgresql',
      'db.query.text': 'SELECT * FROM tickets WHERE id = $1',
      'crewboard.ticket.id': 'example-ticket',
    };
    expect(sanitizeAttributes(attributes)).toEqual(attributes);
  });

  it('drops SQL parameter values', () => {
    expect(
      sanitizeAttributes({
        'db.query.text': 'SELECT * FROM users WHERE email = $1',
        'db.postgresql.values': ['person@example.com'],
        'db.query.parameter.0': 'person@example.com',
      }),
    ).toEqual({ 'db.query.text': 'SELECT * FROM users WHERE email = $1' });
  });

  it('drops captured request and response headers, and the user agent', () => {
    expect(
      sanitizeAttributes({
        'http.request.header.authorization': ['Bearer example-token'],
        'http.request.header.cookie': ['session=example-session'],
        'http.response.header.set-cookie': ['session=example-session'],
        'user_agent.original': 'example-agent/1.0',
        'http.user_agent': 'example-agent/1.0',
        'http.request.method': 'GET',
      }),
    ).toEqual({ 'http.request.method': 'GET' });
  });

  it('drops request and response bodies', () => {
    expect(
      sanitizeAttributes({
        'http.request.body': '{"password":"example-password"}',
        'http.request.body.size': 31,
        'http.response.body': '{"token":"example-token"}',
      }),
    ).toEqual({});
  });

  it('drops client addresses', () => {
    expect(
      sanitizeAttributes({
        'client.address': '192.0.2.10',
        'network.peer.address': '192.0.2.10',
        'http.client_ip': '192.0.2.10',
        'net.peer.ip': '192.0.2.10',
        'net.sock.peer.addr': '192.0.2.10',
        'server.address': '127.0.0.1',
      }),
    ).toEqual({ 'server.address': '127.0.0.1' });
  });

  it('drops client ports', () => {
    expect(
      sanitizeAttributes({
        'network.peer.port': 59_800,
        'client.port': 59_800,
        'net.peer.port': 59_800,
        'net.sock.peer.port': 59_800,
        'server.port': 8080,
      }),
    ).toEqual({ 'server.port': 8080 });
  });

  it('drops every network.peer attribute, including ones added later', () => {
    expect(
      sanitizeAttributes({
        'network.peer.address': '192.0.2.10',
        'network.peer.port': 59_800,
        'network.peer.example': 'example-value',
        'network.protocol.version': '1.1',
      }),
    ).toEqual({ 'network.protocol.version': '1.1' });
  });

  it('drops the query string and strips it, with any fragment, from recorded URLs', () => {
    expect(
      sanitizeAttributes({
        'url.query': 'token=example-token',
        'url.full': 'https://api.example.com/tickets?token=example-token#top',
        'http.url': 'https://api.example.com/tickets?token=example-token',
        'http.target': '/tickets?token=example-token',
      }),
    ).toEqual({
      'url.full': 'https://api.example.com/tickets',
      'http.url': 'https://api.example.com/tickets',
      'http.target': '/tickets',
    });
  });

  it('leaves its argument unchanged', () => {
    const attributes = { 'url.query': 'token=example-token' };
    sanitizeAttributes(attributes);
    expect(attributes).toEqual({ 'url.query': 'token=example-token' });
  });
});

function exampleSpan(): ReadableSpan {
  const spanContext = {
    traceId: '0af7651916cd43dd8448eb211c80319c',
    spanId: 'b7ad6b7169203331',
    traceFlags: TraceFlags.SAMPLED,
  };
  return {
    name: 'GET /tickets',
    kind: SpanKind.SERVER,
    spanContext: () => spanContext,
    startTime: [1, 0],
    endTime: [1, 5],
    status: { code: SpanStatusCode.UNSET },
    attributes: { 'url.full': 'http://api.example.com/tickets?token=example-token' },
    links: [],
    events: [],
    duration: [0, 5],
    ended: true,
    resource: resourceFromAttributes({ 'service.name': 'example-service' }),
    instrumentationScope: { name: 'example-scope' },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

describe('sanitizingExporter', () => {
  it('exports sanitized spans and keeps everything else about them', async () => {
    const recording = createRecordingExporter();
    const exporter = sanitizingExporter(recording.exporter);
    const span = exampleSpan();
    const result = await new Promise((resolve) => {
      exporter.export([span], resolve);
    });

    expect(result).toEqual({ code: ExportResultCode.SUCCESS });
    const [exported] = recording.spans();
    expect(exported?.attributes).toEqual({ 'url.full': 'http://api.example.com/tickets' });
    expect(exported?.spanContext()).toEqual(span.spanContext());
    expect(exported?.name).toBe(span.name);
    expect(exported?.resource).toBe(span.resource);
    expect(exported?.endTime).toEqual(span.endTime);
  });

  it('keeps an exception’s type and the status code, never its message or stack', async () => {
    const recording = createRecordingExporter();
    const span: ReadableSpan = {
      ...exampleSpan(),
      status: { code: SpanStatusCode.ERROR, message: 'agent wrote example-secret' },
      events: [
        {
          name: 'exception',
          time: [1, 1],
          attributes: {
            'exception.type': 'ApplicationFailure',
            'exception.message': 'agent wrote example-secret',
            'exception.stacktrace': 'Error: agent wrote example-secret',
          },
        },
      ],
    };
    await new Promise((resolve) => {
      sanitizingExporter(recording.exporter).export([span], resolve);
    });

    const [exported] = recording.spans();
    expect(exported?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(exported?.events[0]?.attributes).toEqual({ 'exception.type': 'ApplicationFailure' });
    expect(JSON.stringify(exported?.events)).not.toContain('example-secret');
  });

  it('keeps only IDs of the attributes on Temporal’s spans', async () => {
    const recording = createRecordingExporter();
    const span: ReadableSpan = {
      ...exampleSpan(),
      instrumentationScope: { name: '@temporalio/interceptor-workflow' },
      attributes: {
        temporalWorkflowId: 'example-ticket',
        'crewboard.run.id': 'example-run',
        lastFailure: 'agent wrote example-secret',
      },
    };
    await new Promise((resolve) => {
      sanitizingExporter(recording.exporter).export([span], resolve);
    });

    expect(recording.spans()[0]?.attributes).toEqual({
      temporalWorkflowId: 'example-ticket',
      'crewboard.run.id': 'example-run',
    });
  });

  it('flushes and shuts down the exporter it wraps', async () => {
    const calls: string[] = [];
    const exporter = sanitizingExporter({
      export: (_spans, resultCallback) => {
        resultCallback({ code: ExportResultCode.SUCCESS });
      },
      forceFlush: () => {
        calls.push('forceFlush');
        return Promise.resolve();
      },
      shutdown: () => {
        calls.push('shutdown');
        return Promise.resolve();
      },
    });
    await exporter.forceFlush?.();
    await exporter.shutdown();
    expect(calls).toEqual(['forceFlush', 'shutdown']);
  });
});
