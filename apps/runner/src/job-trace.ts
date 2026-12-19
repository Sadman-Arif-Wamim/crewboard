// The runner's part of one trace per run (ADR 0039). A claimed job names the trace it was queued
// in; everything done for it is a span of that trace, and every call to the server says so.
import { currentTraceCarrier, inRemoteTrace, type createUseCaseTracer } from '@crewboard/telemetry';
import type { ClaimedJob } from './api.ts';
import type { ClaimLoopDeps } from './claim-loop.ts';

/** One span per job, from its claim to its completion or release. */
export function inJobTrace(
  tracer: ReturnType<typeof createUseCaseTracer>,
): NonNullable<ClaimLoopDeps['inJob']> {
  return <T>(job: ClaimedJob, work: () => Promise<T>): Promise<T> =>
    inRemoteTrace(job.traceparent === null ? {} : { traceparent: job.traceparent }, () =>
      tracer.inActiveSpan('runner.run_job', (span) => {
        span.setAttribute('crewboard.run.id', job.runId);
        if (job.ticketId !== null) {
          span.setAttribute('crewboard.ticket.id', job.ticketId);
        }
        if (job.briefId !== null) {
          span.setAttribute('crewboard.brief.id', job.briefId);
        }
        return work();
      }),
    );
}

/**
 * `fetch` with the active span's trace context in its headers: Node's own `fetch` is not
 * instrumented, so nothing else would send it.
 */
export function tracedFetch(
  send: (request: Request) => Promise<Response> = (request) => globalThis.fetch(request),
): (request: Request) => Promise<Response> {
  return (request) => {
    const { traceparent, tracestate } = currentTraceCarrier();
    if (traceparent !== undefined) {
      request.headers.set('traceparent', traceparent);
    }
    if (tracestate !== undefined) {
      request.headers.set('tracestate', tracestate);
    }
    return send(request);
  };
}
