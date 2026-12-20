// What the server does with the trace context an HTTP caller sends (ADR 0041). Anyone can send a
// `traceparent`, so a request never continues it: the request's span starts a new trace and links
// to the caller's. Only once a caller is known to be a runner does its work join that trace.
import type { IncomingMessage } from 'node:http';
import {
  context,
  defaultTextMapGetter,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import type { TraceCarrier } from './remote-trace.ts';

const propagator = new W3CTraceContextPropagator();
const callerTraces = new WeakMap<IncomingMessage, TraceCarrier>();

/**
 * Takes the trace headers off an incoming request, before anything continues them, and keeps them
 * for `linkCallerTrace` and `inCallerTrace`.
 */
export function holdCallerTrace(request: IncomingMessage): void {
  const { traceparent, tracestate } = request.headers;
  delete request.headers['traceparent'];
  delete request.headers['tracestate'];
  if (typeof traceparent === 'string') {
    callerTraces.set(request, {
      traceparent,
      ...(typeof tracestate === 'string' ? { tracestate } : {}),
    });
  }
}

/** The span the carrier names, or undefined. Read from a context that holds no span of ours. */
function contextOf(carrier: TraceCarrier) {
  const outside = trace.deleteSpan(context.active());
  const remote = propagator.extract(outside, carrier, defaultTextMapGetter);
  return trace.getSpanContext(remote) === undefined ? undefined : remote;
}

/** Links the request's span to the trace its caller sent, if it sent a valid one. */
export function linkCallerTrace(span: Span, request: IncomingMessage): void {
  const carrier = callerTraces.get(request);
  if (carrier === undefined) {
    return;
  }
  const remote = contextOf(carrier);
  const caller = remote === undefined ? undefined : trace.getSpanContext(remote);
  if (caller !== undefined) {
    span.addLink({ context: caller });
  }
}

/**
 * Runs `work` inside the trace the request's caller sent, under a server span linked to the
 * request's own. Call it only for an authenticated caller that may choose its trace: a runner.
 * Without a valid trace, `work` stays in the request's.
 */
export async function inCallerTrace<T>(
  request: IncomingMessage,
  work: () => Promise<T>,
): Promise<T> {
  const carrier = callerTraces.get(request);
  const remote = carrier === undefined ? undefined : contextOf(carrier);
  if (remote === undefined) {
    return work();
  }
  const requestSpan = trace.getActiveSpan()?.spanContext();
  return trace.getTracer('@crewboard/telemetry').startActiveSpan(
    'runner.request',
    {
      kind: SpanKind.SERVER,
      links: requestSpan === undefined ? [] : [{ context: requestSpan }],
    },
    remote,
    async (span) => {
      try {
        return await work();
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}
