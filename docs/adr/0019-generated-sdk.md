# 19. A generated SDK with idempotent retries

- Status: Accepted
- Date: 2026-12-05

## Context

ADR 0002 generates the TypeScript SDK from the API's OpenAPI description, so the board and the CLI never drift from the server. It leaves open which generator to use, how drift is caught, and what the client does beyond typing requests. ADR 0014 adds that the SDK generates idempotency keys itself. The SDK also runs in the browser, in the board.

## Decision

- **Generation.** `pnpm sdk:generate` has the server write its description to `packages/sdk/openapi.json`, built in-process from the same route schemas it serves. `openapi-typescript` then turns that file into `src/generated/schema.ts`, which holds types only. `openapi-fetch` is the runtime client, typed over the generated `paths`, so every endpoint in the description is callable as soon as it is generated.
- **Drift.** Both generated files are committed. `pnpm sdk:check` regenerates them in memory and fails if either differs; CI runs it on every pull request. Prettier and ESLint skip both files, so a formatter upgrade can never make the check fail.
- **Idempotency.** `POST`, `PUT`, `PATCH` and `DELETE` send the caller's `Idempotency-Key`, or a new random UUID, and every write's result carries the key it used. A write that ends without a response throws `IdempotentWriteError` holding the key, so the caller can retry later under the same key.
- **Retries.** Network errors, `429`, `503` and `409 IdempotencyKeyInFlight` are retried, for reads and writes alike, up to `maxAttempts` (3 by default). The wait is a `Retry-After` header when there is one, otherwise exponential backoff with full jitter. Every attempt sends a copy of the same request, key included. No other `4xx` and no other `5xx` is retried. An overall timeout (30 seconds by default) bounds every attempt and wait, and the client never waits past it.
- **Credentials.** An optional `authorize` function returns the headers for each attempt. It runs before retries too, so a token that expired in between is replaced. Sign-in and agent tokens plug in there without changes to the SDK.
- **Browser safety.** The SDK's source may not import Node built-ins, a rule `pnpm check:boundaries` enforces, and its tsconfig has the DOM types without Node's, so Node-only globals fail the type check. It uses only `fetch`, `AbortSignal`, timers and `globalThis.crypto.randomUUID`. Its generator script runs on Node and sits outside `src/`, with its own tsconfig.
- **Testability.** Time and jitter are injected (`timers`, `random`), so retry tests run against a fake clock and never wait.

## Consequences

- An API change shows up in review as a diff of `openapi.json` and of the generated types.
- A pull request that changes a route without regenerating the SDK fails CI.
- Retrying `503` means a write may run while a previous attempt is still in flight; the `Idempotency-Key` makes that safe (ADR 0014, ADR 0018).
- `openapi-typescript` declares a peer dependency on TypeScript 5. It runs on the `@typescript/typescript6` alias that ADR 0002 already installs, which only raises a peer warning at install time.
- The SDK still exports TypeScript source (ADR 0015). Publishing it to npm is one of the triggers in that record for moving it to compiled output.

## Alternatives considered

- **`@hey-api/openapi-ts`.** Generates a function per operation, but much more code, and it needs its import extensions configured to fit ADR 0015.
- **A generator of our own.** No new dependency, but a lot of code to maintain for what two small libraries already do.
- **Retries left to each caller.** The board, the CLI and the runner would each reinvent them, and could easily retry a write under a new key.
- **Formatting the generated files with Prettier.** Easier to read, but it ties the drift check to the formatter's version.
