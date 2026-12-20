import { IncomingMessage } from 'node:http';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { PrometheusExporter, PrometheusSerializer } from '@opentelemetry/exporter-prometheus';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes, type Resource } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { holdCallerTrace, linkCallerTrace } from './caller-trace.ts';
import type { TelemetryConfig } from './config.ts';
import { sanitizingExporter } from './sanitize.ts';

// Still incubating in the semantic conventions, whose maintainers advise copying such names
// rather than importing them from the unstable entry point.
const ATTR_DEPLOYMENT_ENVIRONMENT_NAME = 'deployment.environment.name';

/** How long one export to the collector may take, so a missing collector cannot stall shutdown. */
const exportTimeoutMs = 5_000;

export interface TelemetryOptions {
  /** Such as `crewboard-server`. */
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly config: TelemetryConfig;
  /** Paths of incoming requests that get no span, such as a liveness probe's. */
  readonly untracedPaths?: readonly string[];
  /** Replaces the OTLP exporter. Tests pass one that records spans in memory. */
  readonly spanExporter?: SpanExporter;
}

/** Running telemetry, owned by a composition root. */
export interface Telemetry {
  /** Exports the spans still buffered, then stops recording. */
  shutdown(): Promise<void>;
  /**
   * Where the SDK sends its spans, sanitized, and what they say of the process. For spans made
   * outside the SDK, such as those Temporal's workflows record in their sandbox.
   */
  readonly spanProcessor: SpanProcessor;
  readonly resource: Resource;
  /**
   * Reads every metric and returns them in Prometheus text format, for the process's own HTTP
   * server to serve at `/metrics`; telemetry opens no port. Rejects if any metric failed to read.
   */
  metricsText(): Promise<string>;
}

/** Whether an incoming request's URL, such as `/healthz?probe=1`, is on an untraced path. */
export function isUntracedRequest(
  untracedPaths: ReadonlySet<string>,
  url: string | undefined,
): boolean {
  const target = url ?? '/';
  const end = target.indexOf('?');
  return untracedPaths.has(end === -1 ? target : target.slice(0, end));
}

/**
 * Starts the OpenTelemetry Node SDK: traces for incoming and outgoing HTTP requests and Postgres
 * queries, sampled by `config.traceSampleRatio` and exported over OTLP/HTTP.
 *
 * Call it before importing anything it instruments, such as `pg` or Fastify: modules loaded
 * earlier are not traced. The OpenTelemetry API keeps the tracer in a process-wide registry, so
 * call it once per process.
 */
export function startTelemetry(options: TelemetryOptions): Telemetry {
  const { config } = options;
  const untracedPaths: ReadonlySet<string> = new Set(options.untracedPaths ?? []);
  const exporter =
    options.spanExporter ??
    new OTLPTraceExporter({
      url: `${config.otlpEndpoint}/v1/traces`,
      timeoutMillis: exportTimeoutMs,
    });

  // Metrics are read on each scrape, never pushed: the Compose stack's Jaeger takes traces only.
  const metricsReader = new PrometheusExporter({ preventServerStart: true });
  const serializer = new PrometheusSerializer();

  const spanProcessor = new BatchSpanProcessor({ exporter: sanitizingExporter(exporter) });
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: options.serviceName,
    [ATTR_SERVICE_VERSION]: options.serviceVersion,
    [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: config.environment,
  });

  // Every component is given explicitly. Left out, the SDK would build it from OTEL_* variables:
  // resource detectors that record the host name and OS user, extra propagators, and metric and
  // log exporters nobody configured.
  const sdk = new NodeSDK({
    resource,
    autoDetectResources: false,
    textMapPropagator: new W3CTraceContextPropagator(),
    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(config.traceSampleRatio),
    }),
    spanProcessors: [spanProcessor],
    metricReaders: [metricsReader],
    logRecordProcessors: [],
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) => {
          if (isUntracedRequest(untracedPaths, request.url)) {
            return true;
          }
          // Runs before the instrumentation reads the headers, so it starts a new trace.
          holdCallerTrace(request);
          return false;
        },
        requestHook: (span, request) => {
          if (request instanceof IncomingMessage) {
            linkCallerTrace(span, request);
          }
        },
        requireParentforOutgoingSpans: true,
      }),
      new PgInstrumentation({
        enhancedDatabaseReporting: false,
        addSqlCommenterCommentToQueries: false,
        enableTraceContextPropagation: false,
      }),
    ],
  });
  sdk.start();
  return {
    shutdown: () => sdk.shutdown(),
    spanProcessor,
    resource,
    metricsText: async () => {
      const { resourceMetrics, errors } = await metricsReader.collect();
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Some metrics could not be read.');
      }
      return serializer.serialize(resourceMetrics);
    },
  };
}
