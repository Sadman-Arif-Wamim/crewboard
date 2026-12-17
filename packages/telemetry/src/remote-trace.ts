// W3C trace context passed inside a message rather than an HTTP header: the runner hands it to its
// agent, whose tool calls carry it back to the server, so a run's work is one trace across all three.
import { context, defaultTextMapGetter, defaultTextMapSetter } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

const propagator = new W3CTraceContextPropagator();

/** The active span's trace context, under its W3C names; empty outside a span. */
export interface TraceCarrier {
  readonly traceparent?: string;
  readonly tracestate?: string;
}

export function currentTraceCarrier(): TraceCarrier {
  const carrier: Record<string, string> = {};
  propagator.inject(context.active(), carrier, defaultTextMapSetter);
  return carrier;
}

/**
 * Runs `work` as part of the trace `carrier` names, so spans it starts are children of the sender's
 * span. A carrier without a valid `traceparent` changes nothing: `work` stays in the active trace.
 * The sender chooses the trace, so it says which work belongs together, never who did it.
 */
export function inRemoteTrace<T>(carrier: object, work: () => T): T {
  const { traceparent, tracestate } = carrier as Record<string, unknown>;
  const sent: Record<string, string> = {};
  if (typeof traceparent === 'string') {
    sent['traceparent'] = traceparent;
  }
  if (typeof tracestate === 'string') {
    sent['tracestate'] = tracestate;
  }
  return context.with(propagator.extract(context.active(), sent, defaultTextMapGetter), work);
}
