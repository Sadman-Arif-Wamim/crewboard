# Phase 0: foundation

- Dates: 2026-12-04 to 2026-12-06

Phase 0 had one goal: a fresh clone, one `docker compose up`, and a person signed in to an empty board, with CI proving it on every pull request. It now does.

## What was built

- **The workspace.** A pnpm monorepo in strict TypeScript on Node.js 26, with the dependency rule from the [engineering standards](../engineering-standards) checked by `pnpm check:boundaries`. Workspace packages export their TypeScript source, so nothing is compiled before it runs ([ADR 0015](../adr/0015-workspace-packages-export-typescript-source)).
- **The core.** `kernel` holds `Result`, branded IDs and the clock, ID and randomness ports. `domain` holds ticket states and transitions and the acyclic dependency graph, with property tests and mutation testing.
- **Storage.** Postgres with plain SQL migrations, row-level security on every organization's data, and a server that refuses to start as a role that escapes it. Events go through a hash-chained event store with a pinned hash format ([ADR 0017](../adr/0017-event-hash-format)).
- **The API server.** Fastify with Zod schemas, problem responses for errors, health and readiness checks, idempotency keys on every write ([ADR 0018](../adr/0018-idempotency-scope-locking-and-cleanup)), and an OpenAPI description from which a typed SDK is generated ([ADR 0019](../adr/0019-generated-sdk)).
- **The worker.** A Temporal worker running an example pipeline, with graceful shutdown and a health check that reports whether it is polling for tasks.
- **Telemetry.** OpenTelemetry traces from the server and the worker, viewed in Jaeger, with personal data and secrets kept out of spans.
- **Sign-in and the board.** Passkey sign-up and sign-in, sessions, and a React board that shows an organization's empty board.
- **The stack.** Docker Compose runs Postgres, Temporal, S3-compatible object storage, Jaeger, a migration job, and the server and worker built from the repository, each with a health check.
- **CI.** Lint, type checks, boundaries, unit and mutation tests, a check that the SDK is up to date, browser tests, the docs build, sign-off and secret scans, CodeQL, and the full stack on amd64 and arm64.
- **The gate.** An end-to-end test starts the stack, checks that the worker and the server are healthy, signs up and signs in with a passkey from Chrome's virtual authenticator, and sees the empty board.
- **Docs.** This site, built from `docs/`, with a quickstart and the decision records.

## Decisions that changed

- **Passkeys instead of GitHub sign-in.** The plan was GitHub sign-in through OAuth, and the phase 0 gate was written as "sign in with GitHub, faked". Passkeys replaced it ([ADR 0020](../adr/0020-passkeys-for-sign-in)): no third-party account, OAuth application or client secret, and no phishing. The gate signs in with a passkey from a virtual authenticator instead, which needs no fake at all: the real server verifies a real, throwaway key.
- **RustFS instead of MinIO.** MinIO's open-source repository was archived, so the stack's object storage is RustFS, reached only through the S3 API so it stays replaceable ([ADR 0016](../adr/0016-s3-compatible-object-storage)).
- **Two TypeScript versions, for now.** TypeScript 7 type-checks the code, while linting runs on the TypeScript 6 compatibility package until TypeScript 7.1 restores the API that typescript-eslint needs ([ADR 0002](../adr/0002-typescript-monorepo)).
- **Idempotency keys belong to a caller.** Keys are scoped to the organization and the person or agent run that sent them, and a concurrent repeat is refused at once rather than left waiting ([ADR 0018](../adr/0018-idempotency-scope-locking-and-cleanup)).

## What's next

Phase 1 builds on this foundation. It opens with a time-boxed spike on capability tokens for agents, which decides between Biscuit and short-lived JWTs ([ADR 0011](../adr/0011-capability-tokens-for-agents)). Follow-ups noticed in phase 0: account recovery and rate limiting for sign-in, a cleanup job for expired sessions, and moving the idempotency cleanup into the worker.
