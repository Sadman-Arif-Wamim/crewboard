import { context, trace } from '@opentelemetry/api';
import { ExportResultCode, getRPCMetadata, RPCType, setRPCMetadata } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

/** An exporter for tests that keeps every span it receives, even after shutdown. */
export interface RecordingExporter {
  readonly exporter: SpanExporter;
  /** The spans exported so far, in the order they arrived. */
  spans(): readonly ReadableSpan[];
}

export function createRecordingExporter(): RecordingExporter {
  const received: ReadableSpan[] = [];
  return {
    exporter: {
      export: (spans, resultCallback) => {
        received.push(...spans);
        resultCallback({ code: ExportResultCode.SUCCESS });
      },
      shutdown: () => Promise.resolve(),
    },
    spans: () => [...received],
  };
}

/** Runs `work` inside a new active span, ending the span when `work` settles. */
export async function inSpan<T>(name: string, work: () => Promise<T> | T): Promise<T> {
  return trace.getTracer('crewboard-tests').startActiveSpan(name, async (span) => {
    try {
      return await work();
    } finally {
      span.end();
    }
  });
}

/** What a traced request recorded about itself. */
export interface TracedRequest<T> {
  readonly result: T;
  readonly traceId: string;
  readonly spanId: string;
  /** The route recorded with `recordRequestRoute`, if any. */
  readonly route: string | undefined;
}

/**
 * Runs `work` inside a span set up the way the HTTP instrumentation sets up an incoming request's,
 * so code under test can be checked without a real socket.
 */
export async function inTracedRequest<T>(work: () => Promise<T> | T): Promise<TracedRequest<T>> {
  const span = trace.getTracer('crewboard-tests').startSpan('GET');
  const requestContext = setRPCMetadata(trace.setSpan(context.active(), span), {
    type: RPCType.HTTP,
    span,
  });
  try {
    return await context.with(requestContext, async () => {
      const result = await work();
      const metadata = getRPCMetadata(context.active());
      return {
        result,
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
        route: metadata?.type === RPCType.HTTP ? metadata.route : undefined,
      };
    });
  } finally {
    span.end();
  }
}
