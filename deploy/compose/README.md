# Compose stack

Everything crewboard depends on, started with one command. It is meant for local development and for single-server installs.

```bash
docker compose -f deploy/compose/compose.yaml up -d
sh deploy/compose/wait-healthy.sh    # with COMPOSE_FILE=deploy/compose/compose.yaml
```

| Service              | What it is                                           | On the host                                                    |
| -------------------- | ---------------------------------------------------- | -------------------------------------------------------------- |
| `postgres`           | Postgres 18: the `crewboard` database and Temporal's | `127.0.0.1:5432`                                               |
| `temporal-schema`    | One-shot job: brings Temporal's schema up to date    |                                                                |
| `temporal`           | Temporal server                                      | `127.0.0.1:7233` (gRPC)                                        |
| `temporal-namespace` | One-shot job: creates the `default` namespace        |                                                                |
| `temporal-ui`        | Temporal web UI                                      | <http://127.0.0.1:8233>                                        |
| `object-storage`     | RustFS, S3-compatible object storage (ADR 0016)      | `127.0.0.1:9000` (S3), <http://127.0.0.1:9001> (console)       |
| `jaeger`             | Jaeger: receives OpenTelemetry traces and shows them | <http://127.0.0.1:16686>, OTLP on `4317` (gRPC), `4318` (HTTP) |

Every long-running service has a health check, and each service starts only after the services it needs are ready. Temporal keeps its data in its own `temporal` and `temporal_visibility` databases, owned by its own role, on the same Postgres (ADR 0004).

## Configuration

The stack runs with no configuration. To change a port or a credential, copy [`.env.example`](.env.example) to `.env` in this folder and edit it. Every default is a placeholder for local development: never reuse them on a server that others can reach.

Temporal's dynamic config, the server settings it rereads every 60 seconds, is in [`temporal/dynamic-config.yaml`](temporal/dynamic-config.yaml).

The crewboard server connects to Postgres as `crewboard_app`, a role that row-level security applies to; it refuses to start as a superuser. [`postgres/init/20-crewboard-app.sql`](postgres/init/20-crewboard-app.sql) creates that role. Its tables and grants come from the migrations, which run as the superuser:

```bash
CREWBOARD_MIGRATION_DATABASE_URL=postgres://postgres:dev-only-postgres-password@127.0.0.1:5432/crewboard \
  pnpm --filter @crewboard/db migrate
```

The Temporal and `crewboard_app` passwords are applied only when the Postgres data volume is first created. To change them later, wipe the data as described below. A data volume created before `crewboard_app` existed lacks the role; wipe it too.

## Stopping and wiping

```bash
docker compose -f deploy/compose/compose.yaml down       # stop, keep the data
docker compose -f deploy/compose/compose.yaml down -v    # stop and delete all data
```

## Running the worker

The Temporal worker connects to this stack's Temporal server with no configuration:

```bash
pnpm --filter @crewboard/worker dev
```

Its settings and their defaults are in [`apps/worker/.env.example`](../../apps/worker/.env.example). It registers its workflows on the `crewboard-pipelines` task queue in the `default` namespace; runs show up in the Temporal UI.

## Traces

The server and the worker send OpenTelemetry traces to this stack's Jaeger with no configuration. Open <http://127.0.0.1:16686> and pick `crewboard-server` or `crewboard-worker`. Each request to the server is one trace, with a span for every Postgres query it makes; `/healthz` is not traced. Log lines written during a request carry its `trace_id` and `span_id`, so a line leads to its trace.

`CREWBOARD_OTLP_ENDPOINT`, `CREWBOARD_ENVIRONMENT` and `CREWBOARD_TRACE_SAMPLE_RATIO` change where traces go and how many are kept; see [`apps/server/.env.example`](../../apps/server/.env.example). Spans never hold SQL parameter values, headers, bodies, query strings, client addresses, or the host and user they run under, and `OTEL_*` variables cannot add them back.

## Tests

With the stack running, `pnpm test:integration` checks that every service answers on its port. CI runs the stack and these tests on amd64 and arm64 for every pull request.
