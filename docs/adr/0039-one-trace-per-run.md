# 0039. One trace from a request through the runs it starts

- Status: Accepted
- Date: 2026-12-19
- Amended: 2026-12-20, requests link their caller’s trace; only runners continue it (ADR 0041)

## Context

Only the server's requests were traced. A failed ticket should be explainable from one trace: the request that started the work, its workflow and activities, the runner, the agent's tool calls and the result. The work crosses places where OpenTelemetry's context is lost: the server starts no workflow itself (the worker's outbox consumers do), a runner learns which job it has only once it has claimed it, and Node's `fetch` is not instrumented.

## Decision

- **The context is stored with the work.** An event's outbox row and a stage job keep the W3C `traceparent` of the span that wrote them (migration 0026), only when it belongs to the trace the event names. Neither is part of the event, so the hash chain and event versions do not change.
- **The dispatcher continues it.** Each consumer runs inside the event's context, and Temporal's official OpenTelemetry interceptors (`@temporalio/interceptors-opentelemetry-v2`) carry it on through the workflow and its activities. The workflow interceptors are bundled with the workflows.
- **The runner continues it.** A claim answers the job's `traceparent`. The runner makes one span per job in that trace, sends the header on the job's calls, and gives the context to the agent in the session's `_meta`, which its MCP calls return (ADR 0031). The claim request cannot be in the trace, so the server records a `stage_job.claimed` span in it.
- **Spans hold IDs, counts and statuses.** `crewboard.ticket.id` or `crewboard.brief.id`, and `crewboard.run.id`. The exporter drops exception messages, stack traces and status messages, which can quote agent text, keeps the exception type and the status code, and keeps only IDs of the attributes on Temporal's spans.
- **Traces go only to `CREWBOARD_OTLP_ENDPOINT`**: the Compose stack's Jaeger, or a collector the operator configures.

## Consequences

- One approval that starts several tickets, and the dependents started later, share one trace. The IDs on the spans tell them apart, and a trace can stay open for as long as a human review waits.
- The interceptors are built on OpenTelemetry 2 and the SDK here is 3, whose span shapes match, so the lockfile holds both versions of `core` and `resources`, and pnpm warns that the 2.x packages declare an older `@opentelemetry/api` than the one installed. There is one `api` among the tracing packages.
- Anything that sends a `traceparent` chooses the trace its spans join. It says which work belongs together, never who did it.

## Alternatives considered

- **The older `@temporalio/interceptors-opentelemetry`**: built on OpenTelemetry 1, whose span shape loses a workflow span's parent with this SDK.
- **A trace ID alone**, which events already record: without the parent span ID, spans would hang from a parent that does not exist.
- **A trace per ticket, linked to the request's**: the criterion is that the workflow appears in the request's own trace.
