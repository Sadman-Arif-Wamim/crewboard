import { isSpanContextValid, trace } from '@opentelemetry/api';

/** The trace context fields of a log line. */
export interface TraceLogFields {
  readonly trace_id?: string;
  readonly span_id?: string;
}

/**
 * Returns the active span's trace and span IDs, or nothing outside a span. Pass it to pino as
 * `mixin`, so every line logged inside a request or span carries them. A span the sampler left
 * out still has IDs, so its lines can be matched with the logs of other processes.
 */
export function traceLogFields(): TraceLogFields {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (spanContext === undefined || !isSpanContextValid(spanContext)) {
    return {};
  }
  return { trace_id: spanContext.traceId, span_id: spanContext.spanId };
}
