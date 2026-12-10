# 22. Metrics in Prometheus format on the health port

- Status: Accepted
- Date: 2026-12-10

## Context

ADR 0003 calls the outbox dispatcher's lag a key metric, and the standards ask for a metric or a documented alert with every new failure mode. crewboard exports traces over OTLP to Jaeger in the Compose stack, but Jaeger accepts only traces, so a metric pushed there would go nowhere. Single-server installs should not need another service just to see one number.

## Decision

- **Code records metrics through the OpenTelemetry API only,** using `registerGauge` from `packages/telemetry` and later helpers like it. No code outside `packages/telemetry` imports an exporter.
- **Each process serves its metrics in Prometheus text format at `/metrics` on its existing health server.** `packages/telemetry` uses `@opentelemetry/exporter-prometheus` as its one metric reader, with its own HTTP server switched off, and gives the composition root `metricsText()`. The worker serves it first; the server will do the same on its own port when it has a metric.
- **Names end in their unit, and the unit field repeats it.** The exporter turns dots into underscores but adds no unit suffix, so the name carries it: `crewboard.outbox.lag_seconds` with unit `s` is exported as `crewboard_outbox_lag_seconds`, with a `# UNIT` line.
- **Metrics carry no organization or user labels.** They stay low in cardinality and hold no tenant data, so the endpoint needs no authorization beyond where its port is published. Compose publishes it on `127.0.0.1` only.
- **A gauge that cannot be read is left out of that scrape** rather than reported with a stale or made-up value, and the failure is logged.

## Consequences

- A Prometheus server, or anything that reads its format, can scrape every process without a collector.
- Metrics are pulled, so a process that is down shows up as a failed scrape rather than as silence.
- The exporter is already a dependency of `@opentelemetry/sdk-node`, so it adds no new code to the install.
- Moving to an OTLP collector later changes only `packages/telemetry`, because code records through the API.

## Alternatives considered

- **An OpenTelemetry Collector in the Compose stack, receiving OTLP metrics.** One more service to run and configure for a handful of metrics.
- **The exporter's own HTTP server on a separate port.** One more port to publish and secure in every deployment.
- **Pushing metrics into the logs.** No standard way to graph or alert on them.
