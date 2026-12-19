import type { Attributes } from '@opentelemetry/api';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

/**
 * Attributes that can carry personal data or secrets: client addresses and ports, the user agent
 * (a request header), the query string and SQL parameter values. Older semantic-convention names
 * are listed too, so switching conventions cannot bring them back.
 */
const droppedKeys: ReadonlySet<string> = new Set([
  'url.query',
  'user_agent.original',
  'http.user_agent',
  'client.address',
  'client.port',
  'http.client_ip',
  'net.peer.ip',
  'net.peer.port',
  'net.sock.peer.addr',
  'net.sock.peer.port',
  'db.postgresql.values',
]);

/**
 * The connection's peer (on a server span, the client), captured headers, bodies and
 * per-parameter query values.
 */
const droppedPrefixes: readonly string[] = [
  'network.peer.',
  'http.request.header.',
  'http.response.header.',
  'http.request.body',
  'http.response.body',
  'db.query.parameter.',
];

/** URL attributes that are kept, without their query string or fragment. */
const urlKeys: ReadonlySet<string> = new Set(['url.full', 'http.url', 'http.target']);

function withoutQuery(value: string): string {
  const end = value.search(/[?#]/);
  return end === -1 ? value : value.slice(0, end);
}

function isDropped(key: string): boolean {
  return droppedKeys.has(key) || droppedPrefixes.some((prefix) => key.startsWith(prefix));
}

/**
 * An exception's message and stack, which can quote what an agent or a person wrote. Its type and
 * the span's status code stay, so failures can still be found.
 */
const droppedEventKeys: ReadonlySet<string> = new Set([
  'exception.message',
  'exception.stacktrace',
]);

/**
 * Temporal's interceptors copy the whole of a workflow's info onto its spans, such as the last
 * failure and the memo, so only these of their attributes are kept, with crewboard's own.
 */
const temporalKeys: ReadonlySet<string> = new Set([
  'temporalWorkflowId',
  'temporalRunId',
  'temporalActivityId',
  // The interceptors' name for a workflow's run ID.
  'run_id',
]);

function temporalAttributes(attributes: Attributes): Attributes {
  return Object.fromEntries(
    Object.entries(attributes).filter(
      ([key]) => temporalKeys.has(key) || key.startsWith('crewboard.'),
    ),
  );
}

function sanitizeEvent(event: ReadableSpan['events'][number]): ReadableSpan['events'][number] {
  const attributes = Object.entries(sanitizeAttributes(event.attributes ?? {})).filter(
    ([key]) => !droppedEventKeys.has(key),
  );
  return { ...event, attributes: Object.fromEntries(attributes) };
}

/** Returns the attributes without any that may hold sensitive data, and URLs without queries. */
export function sanitizeAttributes(attributes: Attributes): Attributes {
  const kept: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (isDropped(key)) {
      continue;
    }
    kept[key] = urlKeys.has(key) && typeof value === 'string' ? withoutQuery(value) : value;
  }
  return kept;
}

function sanitizeSpan(span: ReadableSpan): ReadableSpan {
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    ...(span.parentSpanContext === undefined ? {} : { parentSpanContext: span.parentSpanContext }),
    startTime: span.startTime,
    endTime: span.endTime,
    // A status message is an exception's message by another name.
    status: { code: span.status.code },
    attributes: span.instrumentationScope.name.startsWith('@temporalio/')
      ? temporalAttributes(span.attributes)
      : sanitizeAttributes(span.attributes),
    links: span.links,
    events: span.events.map(sanitizeEvent),
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

/**
 * Wraps an exporter so every span is sanitized just before it leaves the process. The
 * instrumentations are configured not to record such data in the first place; this is the one
 * place that guarantees it, whatever an instrumentation or its configuration does.
 */
export function sanitizingExporter(exporter: SpanExporter): SpanExporter {
  return {
    export: (spans, resultCallback) => {
      exporter.export(spans.map(sanitizeSpan), resultCallback);
    },
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
  };
}
