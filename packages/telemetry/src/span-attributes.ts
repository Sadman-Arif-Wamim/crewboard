import { trace, type Attributes } from '@opentelemetry/api';

/**
 * Adds attributes to the span that is active now, such as a request's span. Keys follow
 * OpenTelemetry semantic conventions or start with `crewboard.`. Outside a span it does nothing.
 */
export function recordSpanAttributes(attributes: Attributes): void {
  trace.getActiveSpan()?.setAttributes(attributes);
}
