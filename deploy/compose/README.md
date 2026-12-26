# Compose stack

crewboard and everything it depends on, started with one command: once every service is ready, <http://localhost:8080> serves the board. It is meant for local development and for single-server installs.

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
| `migrate`            | One-shot job: applies crewboard's migrations         |                                                                |
| `capability-key`     | One-shot job: makes the server's token signing key   |                                                                |
| `server`             | The crewboard server, serving the board              | <http://localhost:8080>                                        |
| `worker`             | The Temporal worker                                  | <http://127.0.0.1:8081/healthz> (health check)                 |
| `runner`             | A runner, only with `--profile runner`               |                                                                |
| `sandbox`            | Where the runner's agents and tests run, with it     |                                                                |
| `ollama`             | A local model's server, only with `--profile ollama` | Nothing: it publishes no port                                  |

Every long-running service has a health check, and each service starts only after the services it needs are ready. The `server` and `worker` images are built from this checkout by [`deploy/docker/Dockerfile`](../docker/Dockerfile); `docker compose up --build` rebuilds them after a change. They run as an unprivileged user, with production dependencies only. Temporal keeps its data in its own `temporal` and `temporal_visibility` databases, owned by its own role, on the same Postgres (ADR 0004).

## Configuration

The stack runs with no configuration. To change a port or a credential, copy [`.env.example`](.env.example) to `.env` in this folder and edit it. Every default is a placeholder for local development: never reuse them on a server that others can reach.

Temporal's dynamic config, the server settings it rereads every 60 seconds, is in [`temporal/dynamic-config.yaml`](temporal/dynamic-config.yaml).

The crewboard server connects to Postgres as `crewboard_app`, a role that row-level security applies to; it refuses to start as a superuser. [`postgres/init/20-crewboard-app.sql`](postgres/init/20-crewboard-app.sql) creates that role. Its tables and grants come from the migrations, which the `migrate` job applies as the superuser before the server starts. To apply them from the host instead, for example after writing a new one:

```bash
CREWBOARD_MIGRATION_DATABASE_URL=postgres://postgres:dev-only-postgres-password@127.0.0.1:5432/crewboard \
  pnpm --filter @crewboard/db migrate
```

The Temporal, `crewboard_app` and `crewboard_worker` passwords are applied only when the Postgres data volume is first created. To change them later, wipe the data as described below. A data volume created before `crewboard_app` existed lacks the role; wipe it too.

The server signs each run's capability token with a private key ([ADR 0011](../../docs/adr/0011-capability-tokens-for-agents.md)). The `capability-key` job makes one on first start and keeps it in the `capability-key` volume, readable only by the user the server runs as, so no key is in the repository or the image. Setting `CREWBOARD_CAPABILITY_PRIVATE_KEY` in `.env` replaces it. After a change of key, tokens signed with the old one are refused.

## Backing up

`sh deploy/compose/backup.sh <new folder>` saves the database and every repository; `restore.sh` restores them into a fresh stack. What a backup leaves out and the restore steps are in [Backup and restore](../../docs/backup-and-restore.md). A test in CI restores a backup into a second stack and checks it.

## Stopping and wiping

```bash
docker compose -f deploy/compose/compose.yaml down       # stop, keep the data
docker compose -f deploy/compose/compose.yaml down -v    # stop and delete all data
```

## The server and the worker

The `server` serves the board and the API on <http://localhost:8080>. Passkeys are scoped to `localhost`, so open the board there, not on `127.0.0.1`; the [quickstart](../../docs/quickstart.md) walks through signing in with a virtual passkey. `/readyz` reports whether the server reaches Postgres.

The `worker` registers its workflows on the `crewboard-pipelines` task queue in the `default` namespace; runs show up in the Temporal UI. It connects to Postgres as `crewboard_worker`, a member of `crewboard_app` that alone may delete old run progress ([ADR 0042](../../docs/adr/0042-backups-online-indexes-and-progress-retention.md)), and, like the server, refuses to start as a role that escapes row-level security. Its health check, <http://127.0.0.1:8081/healthz>, answers `200` only while it polls Temporal for tasks, and `503` naming its state otherwise. The same port serves its metrics in Prometheus text format at <http://127.0.0.1:8081/metrics>. It keeps every project's git repository in the `repositories` volume, at `/var/lib/crewboard/repos` inside its container, and refuses to start if it cannot write there or git does not run ([ADR 0025](../../docs/adr/0025-local-repository-hosting.md)). The server mounts the same volume: it hands a runner the repository of a job it holds as a git bundle ([ADR 0028](../../docs/adr/0028-runners-fetch-repositories-as-bundles.md)), and writes the branch a runner pushes for its run, only under `refs/heads/crewboard/` ([ADR 0029](../../docs/adr/0029-runs-push-their-branch-as-a-bundle.md)). It refuses to start if it cannot read and write the folder or git does not run.

To run either from source with hot reload, stop the stack's copy first so its port is free, then start it with pnpm. The worker needs its database URL against this stack, which the example file already holds, and a folder for repositories, `CREWBOARD_REPOS_DIR`, which you can point anywhere outside the checkout:

```bash
docker compose -f deploy/compose/compose.yaml stop worker
cp apps/worker/.env.example apps/worker/.env
pnpm --filter @crewboard/worker dev
```

The worker's settings and their defaults are in [`apps/worker/.env.example`](../../apps/worker/.env.example).

## A runner

A runner claims stage jobs from the server and runs an agent in each ([ADR 0027](../../docs/adr/0027-stage-jobs-and-the-runner-claim-protocol.md)). For each job it fetches the project's repository from the server and checks out the job's base commit in a workspace of its own, removed when the job ends ([ADR 0028](../../docs/adr/0028-runners-fetch-repositories-as-bundles.md)). It runs the agent there, commits its work, pushes the run's branch to the server, runs the stage's test command and completes the job with the result ([ADR 0029](../../docs/adr/0029-runs-push-their-branch-as-a-bundle.md)). The image runs the built-in simulated agent, which plays scripts rather than doing real work, and warns at startup that it does; to run others, list them as engines in a file and name it in `CREWBOARD_RUNNER_CONFIG_FILE` ([ADR 0043](../../docs/adr/0043-engines-and-agent-profiles.md)); the file and that setting go on the `runner` service, and the programs in the sandbox, as below. It belongs to one organization, so it starts only with the `runner` profile, once you have set that organization's ID, shown on the Agents page, in `.env` as `CREWBOARD_RUNNER_ORG_ID`:

```bash
docker compose -f deploy/compose/compose.yaml --profile runner up -d runner
docker compose -f deploy/compose/compose.yaml logs runner
```

On first start it asks to pair and logs a pairing code: approve it on the Agents page by typing that code. It names itself `CREWBOARD_RUNNER_NAME`, `runner-1` unless set, never the machine's host name. Its credential stays in its own `runner-data` volume, at `/var/lib/crewboard-runner/credential.json`, readable only by the unprivileged user it runs as; it refuses to start if others could read the file. Its workspaces and its cache of each project's repository are in the same volume; it removes what an earlier run left when it starts. If you revoke the runner, it stops and says so: delete the volume, `docker compose -f deploy/compose/compose.yaml rm -sv runner && docker volume rm crewboard_runner-data`, then start it again to pair anew. Its settings are in [`apps/runner/.env.example`](../../apps/runner/.env.example).

### The sandbox

Agents, and the tests of the projects they change, run in the `sandbox` container, never in the runner's ([ADR 0045](../../docs/adr/0045-agent-sandbox.md)). It starts with the runner. It holds no credential, its system is read-only, and a program in it can use at most 2 GiB of memory, 2 processors and 512 processes. Its network has only the runner on it. This needs **Docker Engine 28 or later** (`docker version` shows the server's): an older one does not know the network's isolated mode.

The image holds one real agent, the [reference agent](#the-reference-agent). To run another, put its program in an image built from the sandbox's, and name that image for the `sandbox` service in a Compose file of your own:

```dockerfile
FROM crewboard-sandbox:local
RUN npm install --global example-agent@1.2.3
```

An engine reaches the board's tools and the addresses you list for it, and nothing else. Each is a host and a port, without wildcards:

```json
{
  "engines": [
    {
      "name": "example",
      "command": ["example-agent", "--acp"],
      "pass_env": ["EXAMPLE_API_KEY"],
      "allow_hosts": ["api.example.com:443"]
    }
  ]
}
```

The addresses are reached through the proxy that `HTTP_PROXY` and `HTTPS_PROXY` name, so the agent must honour those. The runner's log names each address it refused. The variables `pass_env` names are the engine's to read, and so the agent's: give it a key you can revoke, with a spending limit.

#### Its keys

Keep an engine's keys in a file that only the runner's user can read, not in the `runner` service's `environment` ([ADR 0046](../../docs/adr/0046-runner-secrets-and-redaction.md)). It is a JSON object of variable names to values:

```json
{ "EXAMPLE_API_KEY": "example-client-secret" }
```

The runner refuses to start if others can read the file. Docker Desktop for Windows cannot show a mounted Windows file as private, so write it into the runner's own volume, which works everywhere. With the object in `engine-keys.json`:

```bash
docker compose -f deploy/compose/compose.yaml --profile runner run --rm --no-deps -T --entrypoint sh runner \
  -c 'umask 077 && cat > /var/lib/crewboard-runner/engine-keys.json && chmod 600 /var/lib/crewboard-runner/engine-keys.json' \
  < engine-keys.json
```

PowerShell has no `<`: there, start the line with `Get-Content -Raw engine-keys.json |` instead. Then delete your copy, and set `CREWBOARD_RUNNER_SECRETS_FILE` to `/var/lib/crewboard-runner/engine-keys.json` on the `runner` service. Deleting the `runner-data` volume deletes the keys too.

A value must have at least 8 characters, and a name may not also be set in the runner's environment. The runner takes the values out of all it sends to the server, and fails a run with `secret_in_change`, pushing nothing, when its change holds one. That goes for every variable in `pass_env`, so put plain settings, such as an address the project may also mention, in the engine's `set_env` instead: an object of names and values, which are not redacted. The runner refuses one that looks like a key.

#### The reference agent

crewboard's own agent plans, builds and checks tickets with a model you run yourself, or one behind an OpenAI-compatible API ([ADR 0047](../../docs/adr/0047-reference-agent-and-plain-settings.md), [ADR 0048](../../docs/adr/0048-planner-and-qa-with-small-models.md)). Choose it for any role on the Agents page. **It has not been tried with a real model yet:** its tests use a fake one, whose replies were written by hand.

```json
{
  "engines": [
    {
      "name": "reference",
      "command": ["node", "/opt/crewboard-agent/apps/agent/src/main.ts"],
      "set_env": {
        "MODEL_PROVIDER": "ollama",
        "MODEL_URL": "http://ollama:11434",
        "MODEL_NAME": "qwen2.5-coder:7b"
      },
      "allow_hosts": ["ollama:11434"]
    }
  ]
}
```

| Variable               | What it is                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `MODEL_PROVIDER`       | `ollama`, or `openai` for a server with an OpenAI-compatible API                                                                       |
| `MODEL_URL`            | Where the API starts: `http://ollama:11434`, or `https://api.example.com/v1`. `allow_hosts` must list its host and port                |
| `MODEL_NAME`           | The model, by the name its server knows                                                                                                |
| `MODEL_CONTEXT_TOKENS` | How much one question and its reply may take, 16384 unless set. No more than the model has, nor, with `openai`, than its server allows |
| `MODEL_API_KEY`        | Its key, if it needs one. Put it in the secrets file and name it in `pass_env`, never in `set_env`                                     |

The stack has an Ollama of its own, which starts only with `--profile ollama`, publishes no port and has Ollama's cloud models turned off. [`ollama/compose.yaml`](ollama/compose.yaml) gives the runner the file above, and [Use a local model](../../docs/local-models.md) has the steps for it and for an Ollama installed on Windows. **Never name a cloud model**, one that ends in `:cloud` or `-cloud`: it runs on Ollama's servers, not on your machine.

#### A project's dependencies

A project's setup command, such as `npm ci`, runs in the sandbox before the agent and again before the tests ([ADR 0054](../../docs/adr/0054-installing-a-projects-dependencies.md)). It can download only from the registries you list in the runner's file, beside `engines`:

```json
{
  "setup": { "allow_hosts": ["registry.npmjs.org:443"] }
}
```

The list is empty by default. Setup then still runs, but can download nothing. Some packages download files from other hosts: a run's page names each address setup was refused, so you can decide whether to list it. Setup gets no key, so registries that need a login do not work. It has 10 minutes each time, which `CREWBOARD_RUNNER_SETUP_TIMEOUT_MS` on the `runner` service changes.

A project's tests have no network at all, except to servers they start themselves on `localhost`.

The files of one job may take 10 GiB on the sandbox's disk, which `CREWBOARD_SANDBOX_MAX_DISK_BYTES` in `.env` changes. A program is stopped above that, and when less than 2 GiB is free.

**When you upgrade the runner, rebuild the sandbox's image too,** and any image you built from it. If the sandbox is older than its runner, the runner takes no jobs, and its log and the Agents page say so. Add `setup` to the runner's file only after that: an older runner refuses it.

If the sandbox is unreachable, or a program in it can get out, the runner claims no job until that is fixed, and its log says why. One sandbox serves one runner: a second runner needs a sandbox, a network and a workspace volume of its own.

## Traces

The server and the worker send OpenTelemetry traces to this stack's Jaeger with no configuration. Open <http://127.0.0.1:16686> and pick `crewboard-server` or `crewboard-worker`. Each request to the server is one trace, with a span for every Postgres query it makes; `/healthz` is not traced. Log lines written during a request carry its `trace_id` and `span_id`, so a line leads to its trace.

`CREWBOARD_OTLP_ENDPOINT`, `CREWBOARD_ENVIRONMENT` and `CREWBOARD_TRACE_SAMPLE_RATIO` change where traces go and how many are kept; see [`apps/server/.env.example`](../../apps/server/.env.example). Spans never hold SQL parameter values, headers, bodies, query strings, client addresses, or the host and user they run under, and `OTEL_*` variables cannot add them back.

## Tests

`CREWBOARD_SANDBOX_TEST=true pnpm exec vitest run --project integration deploy/compose/sandbox.int.test.ts` runs a hostile agent in the sandbox, and beside the runner to show its attacks are real. It needs the stack running and the `runner` and `sandbox` images built, and CI runs it too. `deploy/compose/dependencies.int.test.ts`, run the same way, installs a project's dependency from a registry it starts itself.

With the stack running, `pnpm test:integration` checks that every service answers on its port. The worker's integration tests that run an outbox dispatcher start a Postgres of their own with Testcontainers, so they also need Docker, and use the stack's Temporal: the stack's worker delivers every event in the stack's database, and would take theirs. `pnpm --filter @crewboard/web run test:e2e:real` starts the stack itself, then checks in Chromium that the worker and server are healthy and that a person can sign up and sign in with a virtual passkey and see the empty board. It also has an engine print a made-up key everywhere it can, and searches the databases, logs, traces and API for it, and has the reference agent take a brief from its plan to a merged change with a fake model whose replies were written by hand. A smoke test with a real model is skipped unless `CREWBOARD_MODEL_SMOKE=true`. Those two tests and the phase 1 gate replace the stack's runner. CI runs the stack and both test suites on amd64 and arm64 for every pull request.
