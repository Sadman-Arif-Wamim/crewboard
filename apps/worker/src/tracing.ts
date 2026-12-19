// The worker's part of one trace per run (ADR 0039): Temporal's OpenTelemetry interceptors on
// its client, its activities and its workflows, and the crewboard IDs on each activity's span.
import { createRequire } from 'node:module';
import { recordSpanAttributes, type Telemetry } from '@crewboard/telemetry';
import type { ClientInterceptors } from '@temporalio/client';
import {
  makeWorkflowExporter,
  OpenTelemetryActivityInboundInterceptor,
  OpenTelemetryActivityOutboundInterceptor,
  OpenTelemetryWorkflowClientInterceptor,
} from '@temporalio/interceptors-opentelemetry-v2';
import type { ActivityInterceptorsFactory, WorkerOptions } from '@temporalio/worker';

/** The workflows' interceptors, which are bundled with the workflows. */
export const workflowInterceptorModules: readonly string[] = [
  createRequire(import.meta.url).resolve(
    '@temporalio/interceptors-opentelemetry-v2/lib/workflow-interceptors',
  ),
];

/** The interceptors of a client that starts or signals workflows. */
export function tracingClientInterceptors(): ClientInterceptors {
  return { workflow: [new OpenTelemetryWorkflowClientInterceptor()] };
}

/** The attribute of each ID an activity's request can name. */
const requestIds = {
  ticketId: 'crewboard.ticket.id',
  briefId: 'crewboard.brief.id',
  runId: 'crewboard.run.id',
} as const;

/** The IDs named by an activity's request, and nothing else of it. */
export function requestAttributes(request: unknown): Record<string, string> {
  if (typeof request !== 'object' || request === null) {
    return {};
  }
  const values = request as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    Object.entries(requestIds).flatMap(([field, attribute]) => {
      const value = values[field];
      return typeof value === 'string' ? [[attribute, value]] : [];
    }),
  );
}

const identifiedActivities: ActivityInterceptorsFactory = () => ({
  inbound: {
    execute: (input, next) => {
      recordSpanAttributes(requestAttributes(input.args[0]));
      return next(input);
    },
  },
});

/**
 * What `Worker.create` takes to trace its workflows and activities. `bundled` says the workflows
 * come prebuilt, with their interceptors already inside.
 */
export function workerTracing(
  telemetry: Pick<Telemetry, 'spanProcessor' | 'resource'>,
  bundled: boolean,
): Pick<WorkerOptions, 'interceptors' | 'sinks'> {
  const exporter = makeWorkflowExporter(telemetry.spanProcessor, telemetry.resource);
  return {
    sinks: { exporter },
    interceptors: {
      ...(bundled ? {} : { workflowModules: [...workflowInterceptorModules] }),
      activity: [
        (context) => ({
          inbound: new OpenTelemetryActivityInboundInterceptor(context),
          outbound: new OpenTelemetryActivityOutboundInterceptor(context),
        }),
        // Inside Temporal's, so the activity's span is the active one.
        identifiedActivities,
      ],
    },
  };
}
