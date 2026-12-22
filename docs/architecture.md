# Architecture overview

This page describes what exists in the code today. Anything marked <Badge type="info" text="Planned" /> is decided but not built yet, and links to the decision record that describes it.

## A modular monolith

crewboard is one codebase built from hexagonal modules ([ADR 0007](adr/0007-modular-monolith-hexagonal-modules)). Business decisions are pure functions; I/O happens in adapters at the edges. Each app is a composition root that wires adapters to ports by hand, with no dependency injection container. Everything is TypeScript on Node.js 26 in one pnpm workspace ([ADR 0002](adr/0002-typescript-monorepo)).

## Apps

| App           | What it does today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server` | The HTTP API (Fastify). It signs people in with passkeys, scopes each request to the organization it names, makes writes idempotent, publishes its OpenAPI description and, in production, serves the built board.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/web`    | The board (React and Vite): sign-up and sign-in, organizations, projects, the live board and ticket panel, review of each change with its diff, briefs and their plans, runners, and a live view of each run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `apps/worker` | A Temporal worker. It creates each project's repository ([ADR 0025](adr/0025-local-repository-hosting)), runs the ticket pipeline workflow ([ADR 0033](adr/0033-ticket-pipeline-workflow)), merges approved work ([ADR 0035](adr/0035-merging-approved-work)), and delivers the outbox to its consumers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `apps/runner` | Pairs with an organization, then claims stage jobs and keeps their leases ([ADR 0027](adr/0027-stage-jobs-and-the-runner-claim-protocol)). It fetches each job's repository through the API and checks out the job's base commit in a git worktree of its own ([ADR 0028](adr/0028-runners-fetch-repositories-as-bundles)). It runs the engine the claim chose over ACP in that workspace, one of those it told the server it has (the built-in simulated agent by default, [ADR 0043](adr/0043-engines-and-agent-profiles)), commits its work as crewboard, pushes the run's branch, runs the stage's test command and completes the job with the result ([ADR 0029](adr/0029-runs-push-their-branch-as-a-bundle)). Agents and tests run in a sandbox container of their own, which reaches only what the runner passes on ([ADR 0045](adr/0045-agent-sandbox)). |

- `apps/cli` <Badge type="info" text="Planned" />: a command-line client built on the generated SDK.

## Packages and the dependency rule

Dependencies point inward only, and `pnpm check:boundaries` fails the build on any edge that breaks the rule:

```text
kernel  <-  role-contracts  <-  domain, pipeline-spec  <-  app  <-  db, telemetry, git, sim  <-  apps/*
```

| Package                   | What it holds today                                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/kernel`         | `Result`, branded IDs, the `Clock`, `IdGenerator` and `Random` ports, and error base types.                                                                                                                               |
| `packages/domain`         | Pure rules: identity, projects, tickets and their graph, leases, stage jobs and their results, reviews, briefs and plans, and the event catalogue.                                                                        |
| `packages/role-contracts` | What each agent role is told, may use and must produce, as versioned files (ADR 0044).                                                                                                                                    |
| `packages/pipeline-spec`  | The [pipeline file](reference/pipeline)'s schema, validator and default, and what each stage does for its ticket.                                                                                                         |
| `packages/app`            | The use cases for identity, projects, tickets, runners, stage jobs, pipelines, reviews, plans and agents' tools, written against ports the package defines.                                                               |
| `packages/db`             | Postgres adapters: migrations, the event store and outbox, idempotency records, and the storage each use case needs.                                                                                                      |
| `packages/telemetry`      | OpenTelemetry setup for the server, the worker and the runner, exporting OTLP.                                                                                                                                            |
| `packages/sdk`            | The TypeScript client generated from the server's OpenAPI description, with idempotent retries ([ADR 0019](adr/0019-generated-sdk)).                                                                                      |
| `packages/git`            | Runs git with an argument array and a minimal environment, for the worker, the server and the runner, without hooks, signing or the host's configuration. Only the runner's agent and test commands start other programs. |
| `packages/sim`            | A simulated ACP agent that plays scripted sessions, the demo's among them, the same for the same script, seed, stage and attempt ([ADR 0040](adr/0040-telling-agents-their-stage-and-attempt)).                           |

Workspace packages export their TypeScript source, with no build step ([ADR 0015](adr/0015-workspace-packages-export-typescript-source)).

- Deterministic simulation of the scheduler and pipelines in `packages/sim` <Badge type="info" text="Planned" />, under a seeded clock and injected faults ([ADR 0012](adr/0012-deterministic-simulation-testing)).

## Data

Postgres is the only database ([ADR 0003](adr/0003-postgres-event-log-and-outbox)).

- **Tenancy.** Every organization-scoped table has an `org_id`, and row-level security enforces it under the application's role. The server refuses to connect as a superuser.
- **Event log.** Events are appended only through the event store. Each organization's events form a SHA-256 hash chain ([ADR 0009](adr/0009-tamper-evident-event-log)), in the exact format of [ADR 0017](adr/0017-event-hash-format), and a verifier can recompute any chain. Events are versioned ([ADR 0010](adr/0010-versioned-events-with-upcasters)).
- **Outbox.** The event store writes an outbox row in the same transaction as each event. A dispatcher in the worker delivers each event to registered consumers at least once, in order within an organization ([ADR 0021](adr/0021-outbox-delivery)). Its lag is a metric that the worker serves at `/metrics` ([ADR 0022](adr/0022-metrics-on-the-health-port)).
- **Idempotency.** API writes accept an `Idempotency-Key` and replay the stored response, scoped to the organization and the caller ([ADR 0014](adr/0014-idempotency-keys-with-stored-responses), [ADR 0018](adr/0018-idempotency-scope-locking-and-cleanup)).
- **Sign-in.** People sign in with passkeys only, and sessions live in a `__Host-` cookie ([ADR 0020](adr/0020-passkeys-for-sign-in)).

Still to come:

- More outbox consumers <Badge type="info" text="Planned" />, such as webhooks ([ADR 0003](adr/0003-postgres-event-log-and-outbox)). Today's three start a new project's repository workflow, tell ticket pipelines how their stage jobs ended, and start the pipelines of tickets that become ready.
- A nightly job that verifies every chain <Badge type="info" text="Planned" /> ([ADR 0009](adr/0009-tamper-evident-event-log)).
- Run artifacts in object storage <Badge type="info" text="Planned" />. The Compose stack already runs RustFS, but no code uses it yet ([ADR 0016](adr/0016-s3-compatible-object-storage)).

## Pipelines and agents

Temporal runs in the Compose stack, and the worker connects to it.

- Each ticket's pipeline is a Temporal workflow, with stages as activities and human gates as signals ([ADR 0004](adr/0004-temporal-for-pipelines), [ADR 0033](adr/0033-ticket-pipeline-workflow)). An agent stage queues a stage job and waits without holding a worker slot; the outbox tells Temporal when the job ends ([ADR 0032](adr/0032-agent-stages-complete-asynchronously)). A ticket's pipeline starts by itself once the ticket is ready and everything it waits for is done ([ADR 0034](adr/0034-starting-ready-tickets)). Its merge stage merges exactly the commit a person approved, one merge at a time in each repository ([ADR 0035](adr/0035-merging-approved-work)). At a human stage the workflow opens a review; a person approves or asks for changes on exactly the commit whose diff they saw, and the outbox tells the workflow ([ADR 0036](adr/0036-human-review-gate)). A route to mark a ticket ready <Badge type="info" text="Planned" /> comes next.
- A person writes a brief, a planner run proposes tickets with their dependencies, and only a person's approval of that exact plan creates them, ready to start ([ADR 0037](adr/0037-planner-runs-and-plan-approval)).
- Runners pair with an organization ([ADR 0026](adr/0026-runner-pairing)): a runner asks, a signed-in person types the code from its log to approve it, and the runner then receives a credential of its own, which can be revoked.
- Runners claim stage jobs through leases with fencing tokens, so a runner that wakes up late can never overwrite newer work ([ADR 0008](adr/0008-leases-with-fencing-tokens), [ADR 0027](adr/0027-stage-jobs-and-the-runner-claim-protocol)). Every write after a claim sends the lease's token, and a stale one is refused with nothing changed.
- Runners drive agents over ACP, and the server offers agents the board's tools over MCP ([ADR 0005](adr/0005-acp-and-mcp-for-agents), [ADR 0031](adr/0031-mcp-server-for-agents)). At `/v1/orgs/{org_id}/mcp` an agent reads its ticket and the tickets it waits for, posts progress, attaches text documents and asks for a review. Every call's decision is an event, and every write is fenced by the run's lease.
- Each run gets a capability token ([ADR 0011](adr/0011-capability-tokens-for-agents)): a short-lived signed token naming its ticket, its allowed tools and its lease. One policy function decides every tool call from it, and a new lease makes it useless. The runner fetches it once it holds the job, and the server never stores it ([ADR 0030](adr/0030-delivering-capability-tokens)). It passes the token to the agent when their session starts, and keeps it out of what the agent says back.
- Members watch a run live ([ADR 0038](adr/0038-members-read-run-progress)): its jobs, the runner holding each, and its agent's session entry by entry, streamed as server-sent events with the live feed's limits. Everything an agent wrote is shown only as text.
- A merge queue for agent pull requests <Badge type="info" text="Planned" /> ([ADR 0013](adr/0013-merge-queue-for-agent-pull-requests)).

## Observability

The server, the worker and the runner export OpenTelemetry traces over OTLP, and the Compose stack runs Jaeger to view them. A request, the workflows it starts, their runs and the agents' tool calls are one trace ([ADR 0039](adr/0039-one-trace-per-run)). With `CREWBOARD_TRACE_URL_TEMPLATE` set, the board's run view links each job to its trace ([ADR 0038](adr/0038-members-read-run-progress)).

## Further reading

- [Engineering standards](engineering-standards): the architecture rules, code standards and tests every change follows.
- [Decision records](adr/): the full reasoning behind each choice, including the alternatives considered.
