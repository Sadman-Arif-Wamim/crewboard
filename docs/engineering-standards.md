# Engineering standards

These standards apply to every change to crewboard. The reasons behind the larger choices are in the [decision records](adr/).

`crewboard` is a placeholder name. Use it exactly as written, lowercase and one word, in code, package names (`@crewboard/*`) and environment variables (`CREWBOARD_*`), so the project can be renamed with one search and replace.

## Architecture in one paragraph

crewboard is a **modular monolith** built from **hexagonal modules** (ADR 0007). Each module is a workspace package with a small public API. Business decisions are pure functions in a **functional core**; I/O lives in an **imperative shell** of adapters. The same codebase runs as three processes, `server`, `worker` and `runner`, each with its own composition root that wires adapters to ports. Splitting into services is a later decision, made only when a measured need appears.

## Repository layout and dependency rule

```text
apps/                       composition roots: wire adapters to ports, nothing else imports them
  server/                   HTTP and SSE adapter, MCP board tools
  worker/                   Temporal adapter, scheduler loop
  runner/                   ACP adapter, workspaces
  agent/                    the reference agent, an engine a runner can start
  web/                      the board (React)
  cli/
packages/
  kernel/                   Result, branded IDs, Clock, IdGenerator, Random, error base types
  role-contracts/           what each agent role is told, may call and may do, as versioned data
  domain/                   tickets, graph, pipelines, leases: pure rules, no I/O
  app/                      use cases (commands and queries) written against ports
  db/                       Postgres adapters: repositories, event store, outbox, idempotency store
  pipeline-spec/            pipeline file schema and validator
  sdk/                      TypeScript client generated from OpenAPI
  sim/                      deterministic simulation harness and the simulated ACP agent
  telemetry/                OpenTelemetry setup
  ui/                       shared React components
deploy/compose/             Docker Compose for local development and single-server installs
docs/adr/                   architecture decision records
docs/devlog/                one short note per sprint
```

Dependencies point inward only:

```text
kernel, role-contracts  <-  domain  <-  app  <-  db, telemetry, sim  <-  apps/*
```

`domain` imports only `kernel` and `role-contracts`. `app` defines the ports it needs (`TicketRepository`, `EventStore`, `Clock`) and never imports an adapter. `pnpm check:boundaries` fails the build on any edge that breaks this rule. A package is created only when an issue needs it.

## Commands

```bash
pnpm install
pnpm dev                       # server, worker and web with hot reload
pnpm test                      # unit and property tests
pnpm test:integration          # Testcontainers: real Postgres and Temporal
pnpm test:sim                  # deterministic simulation; SIM_SEED=<n> replays one run
pnpm test:mutation             # Stryker on kernel, domain and app
pnpm lint
pnpm typecheck
pnpm check:boundaries
pnpm sdk:generate               # regenerate packages/sdk after an API change; CI runs sdk:check
pnpm docs:dev                   # the docs site from docs/; pnpm docs:build fails on a dead link
docker compose -f deploy/compose/compose.yaml up -d
```

## Stack

- Node.js 26 LTS, TypeScript 7 (`tsc` for type checking), ES modules only, pnpm workspaces
- ESLint with typescript-eslint for type-aware rules. Until TypeScript 7.1 is stable, it runs against Microsoft's `@typescript/typescript6` compatibility package
- Fastify with Zod schemas; the OpenAPI description is generated from them
- Postgres with plain SQL migrations and a typed query builder
- Temporal TypeScript SDK
- React, Vite, TanStack Router and TanStack Query
- Vitest, fast-check, Stryker, Testcontainers, Playwright, k6
- OpenTelemetry JS SDK exporting OTLP

A new dependency is proposed in the pull request description, with what it replaces or why nothing on this list covers the need.

## Architecture rules

These are invariants. A change that seems to need breaking one is raised in an issue first.

1. **Status changes only through transitions.** A ticket's status is derived from domain transitions in `packages/domain`; no code writes it directly.
2. **One transaction per decision.** A use case loads state, calls a pure domain function that returns a decision (new state, events, follow-up commands), and persists all of it, including the outbox rows, in one transaction.
3. **Events are append-only, versioned and chained.** Events are written only through the event store, which records `type`, `version` and the hash of the organization's previous event (ADR 0009). An event's shape never changes in place; a new version plus an upcaster does (ADR 0010).
4. **Tenancy is enforced twice.** Every organization-scoped table has `org_id`, and Postgres row-level security enforces it under the application's role.
5. **The ticket graph stays acyclic.** Adding an edge locks the project row and checks for a cycle in the same transaction.
6. **Every write is idempotent.** API writes accept `Idempotency-Key` and replay the stored response (ADR 0014); every external side effect carries its own idempotency key.
7. **Leases carry fencing tokens.** Every write from a runner includes its lease's fencing token, and the server rejects stale ones (ADR 0008).
8. **Agents reach only the API.** Runners and agents never touch Postgres or Temporal, and every MCP tool call is authorized against the run's capability token (ADR 0011).
9. **The core is deterministic.** `domain` and `app` never read the clock, generate IDs or use randomness directly; they receive `Clock`, `IdGenerator` and `Random` from `kernel`. Deterministic simulation depends on this (ADR 0012).
10. **People decide at human gates.** A human gate accepts only a signed-in person's session, never an API token or an agent token.

## Code standards

### Design

- **Functional core, imperative shell.** Decide in pure functions; perform effects at the edges. A function that both decides and does I/O gets split.
- **Make illegal states unrepresentable.** Each state is its own variant of a discriminated union. No boolean flags that can combine into impossible states, and no optional fields that are "required only when".
- **Parse, don't validate.** `unknown` becomes a domain type exactly once, at the boundary (Zod, then branded types). Inside, nothing re-checks what the types already guarantee.
- **Branded IDs.** `TicketId`, `RunId`, `OrgId` and the rest are distinct types; raw strings never cross a function boundary as IDs.
- **Explicit dependencies.** Dependencies are parameters. No module-level singletons, service locators, decorators or DI containers; each app's composition root wires everything by hand.
- **Small public surfaces.** Each package exposes only what its `exports` map lists. Deep imports into another package's internals are forbidden.
- **Boring over clever.** Plain functions and data first. An abstraction arrives with the second real use, not the first.

### Types

- `tsconfig` enables `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noPropertyAccessFromIndexSignature` and `verbatimModuleSyntax`.
- No `any`, no non-null assertions (`!`). A type assertion (`as`) appears only inside a parser or adapter, with a comment saying why it is safe.
- Every `switch` over a union is exhaustive and ends in `assertNever`.
- Data is `readonly` by default; functions never mutate their arguments.
- No `enum`. `as const` objects and union types instead; `satisfies` checks configuration objects.

### Errors

- **Expected failures are values.** Domain and app functions return `Result<T, E>` with discriminated error types that carry stable codes, such as `TicketNotReady` or `CycleDetected`.
- **Exceptions mean bugs or infrastructure faults**, never business outcomes.
- Errors map to HTTP problem responses (RFC 9457) in one place in the server.
- An error is logged once, at the boundary that handles it. Errors are never swallowed, and never logged and rethrown.

### Async and resources

- No floating promises: every promise is awaited or handed to something that owns it.
- Every I/O call has a timeout and accepts an `AbortSignal`.
- Only idempotent operations are retried, with bounded attempts and exponential backoff with jitter.
- Shutdown stops accepting work, drains in-flight work, then closes pools, in that order.

### Data access

- SQL lives only in `packages/db`, always parameterized.
- A new query on a hot path ships with its `EXPLAIN (ANALYZE)` output in the pull request, plus an index if needed.
- No N+1 queries; loads are batched.
- Migrations are expand-then-contract. A column is never dropped in the same release as the code that stops using it.

### Observability

- One span per use case, named `app.<command>`. Attributes follow OpenTelemetry semantic conventions, plus `crewboard.*` keys such as `crewboard.ticket.id` and `crewboard.run.id`.
- Logs are structured events with a `trace_id`. No personal data or secrets in logs or spans.
- A new failure mode ships with a metric or a documented alert.

### API design

- Resource-oriented REST with plural nouns, cursor pagination, UTC timestamps in ISO 8601, and problem responses for errors.
- Writes accept `Idempotency-Key`. Updates use `ETag` and `If-Match` for optimistic concurrency.
- Writes return a consistency token (the event log position). Reads and the live feed accept it and wait until projections catch up, which gives read-your-writes.
- No breaking changes to a released API; it evolves by adding fields and endpoints.

### Performance budgets

A change that makes one of these worse says so in its pull request.

| Path                                   | Budget (p95) |
| -------------------------------------- | ------------ |
| API request at 100 requests per second | under 200 ms |
| Event from commit to browser           | under 500 ms |
| Dependency check when adding an edge   | under 50 ms  |

### Security

- Least privilege everywhere: database roles, tokens, agent tools.
- Secrets come from the environment and are never logged or committed.
- Untrusted input (ticket text, repository files, agent output) is never interpolated into shell commands, SQL or prompts that carry authority.

### Comments and naming

- Comments explain why, or a constraint the code cannot show. No comments that restate the code, no commented-out code, no TODOs; open an issue instead.
- TSDoc only on exported package APIs.
- Names use the domain's words: ticket, run, gate, lease, lane, sprint. Functions are verbs, booleans read as questions (`isReady`), and units are in names (`timeoutMs`).

## Tests

- **Levels:** unit and property tests for `domain` and `app`; integration tests with real Postgres and Temporal through Testcontainers; contract tests for the OpenAPI description, the MCP tools and the runner against the simulated agent; Playwright end to end; deterministic simulation; k6 load tests.
- **Properties for invariants.** Graph, state-machine and lease rules get property-based tests with fast-check.
- **Mutation testing.** Stryker runs on `kernel`, `domain` and `app`; CI fails below a mutation score of 80%.
- **Deterministic simulation.** Scheduler and pipeline logic run in `packages/sim` under a seeded clock, seeded randomness and injected faults. A failing run prints its seed; `SIM_SEED=<n> pnpm test:sim` replays it exactly.
- **Determinism everywhere.** No real time, network or sleeps in unit tests; the fake clock instead.
- **Names state behaviour**, for example `rejects an edge that would create a cycle`.
- **Builders, not shared fixtures.** Each test builds the data it needs.
- A bug fix starts with a failing test.

## Git workflow

- One issue per branch, named `t-<issue number>-<short-slug>`, for example `t-12-worker-skeleton`.
- Conventional Commits: `feat(server): add health endpoint`, `fix(domain): reject self-dependency`.
- Every commit is signed off under the Developer Certificate of Origin (`git commit -s`).
- Small commits that each build and pass tests. Nothing is pushed to `main` directly; every change arrives through a pull request whose description says `Closes #<issue number>`.
- Secrets, `.env` files and real tokens are never committed. `.env.example` holds placeholders only.
- Two hooks in `.githooks/` enforce this locally; enable them with `git config core.hooksPath .githooks`. `pre-commit` scans staged changes for secrets with gitleaks. `commit-msg` rejects messages that are not Conventional Commits, have a first line over 72 characters or ending in a full stop, lack a blank line before the body, wrap the body past 72 characters, or are not signed off.

## Self-review before opening a pull request

- [ ] Which architecture rules does this change touch, and are they still enforced?
- [ ] Can any new type represent an impossible state?
- [ ] Are the error paths tested, not only the happy path?
- [ ] Does new I/O have a timeout, cancellation and idempotency?
- [ ] Is the new path visible in traces, logs or metrics?
- [ ] Is every migration safe to deploy both before and after the code change?
- [ ] Are docs and decision records updated where needed?

## Decisions

Architecture decisions live in `docs/adr/`, one decision per numbered file. A change that contradicts an accepted record is discussed first. A change that makes a new, real decision adds a record in the same pull request.

## Definition of done

1. Every acceptance criterion in the issue is met.
2. `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries` and the relevant tests pass.
3. The self-review checklist is answered.
4. The pull request description, under 150 words, says what changed, any decision the issue or records did not cover, and follow-up work noticed along the way.
