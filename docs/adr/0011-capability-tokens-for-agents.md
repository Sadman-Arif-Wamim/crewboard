# 11. Capability tokens for agents

- Status: Accepted, with EdDSA JWTs rather than Biscuit
- Date: 2026-12-04
- Amended: 2026-12-17, the spike chose the token format

## Context

Agents are untrusted. They run on users' machines and read untrusted input such as ticket text and repository files, so prompt injection is expected. Their authority must be narrow (one ticket, a fixed tool list), short-lived, checked on every call and auditable. From phase 2, a runner may hand part of a task to a sub-agent, which must receive strictly less authority than its parent.

This record first proposed **Biscuit** tokens, which any holder can narrow offline, with EdDSA JWTs as the fallback. A time-boxed spike was to decide, by measuring the JavaScript binding on Node.js 26.

## Decision

Each run's capability is a short-lived **JWT signed with EdDSA** (Ed25519), made and checked by the `jose` library.

- The server mints a token per run. It is signed with the server's private key and states the organization, project, ticket, run, stage job, fencing token (ADR 0008), allowed tools and expiry. The stage job is named because a run has several stages, and each job has fencing tokens of its own.
- The MCP server authorizes every tool call through one policy function, given the token, the tool, the resource and the job's current lease, and records the decision in the event log.
- A sub-agent receives a fresh, narrower token minted by the server. Nobody else can make or narrow one.

## The spike

Measured on 2026-12-17 with a throwaway script on Node.js 26.14.0, on one x64 Windows machine: `@biscuit-auth/biscuit-wasm` 0.7.0 against `jose` 6.3.1. Both tokens carried the same claims. Each call verified the token and authorized one tool, 20,000 calls a round, three rounds in one process. Biscuit had to pass every check, with a p99 under 5 ms.

| Check                     | Biscuit                         | EdDSA JWT (`jose`)     |
| ------------------------- | ------------------------------- | ---------------------- |
| p50 per call, by round    | 0.208, 0.266, 0.280 ms          | 0.144, 0.141, 0.140 ms |
| p95 per call, by round    | 1.340, 11.792, 18.847 ms        | 0.167, 0.162, 0.157 ms |
| p99 per call, by round    | **1.902, 12.292, 19.517 ms**    | 0.208, 0.188, 0.183 ms |
| WebAssembly memory        | **990 MiB after 60,000 calls**  | none used              |
| Token size                | 896 characters                  | 662 characters         |
| Runs on Node.js 26        | yes, as an experimental feature | yes                    |
| Attenuation               | works                           | not offered            |
| Licence and npm publisher | Apache-2.0, a personal account  | MIT, published from CI |

- **Latency and memory decided it.** In a fresh process, with every object freed as the binding documents, Biscuit kept about 17 KiB of WebAssembly memory per call, and its p99 rose steadily from 0.65 to 4.99 ms over 60,000 calls. A server checking every tool call would slow down until it ran out of memory.
- **Its default limits refuse valid tokens.** With the binding's default run limits, 1,062 of the last round's 20,000 valid calls were refused with a timeout. The runs in the table raised the limit to 1 second.
- **Node.js 26 loads it without a flag,** also after telemetry has started, but warns that importing WebAssembly modules "is an experimental feature and might change at any time".
- **Attenuation works.** A narrowed token lost the tools it gave up, and no appended block added a tool, a ticket or a fencing token, or undid the narrowing.
- **Maintenance was acceptable.** 0.7.0 is no longer a beta, though still before 1.0; the previous stable release was almost 15 months older. It has two npm maintainers and no provenance attestation.

## Consequences

- A leaked agent token is useful only for one ticket and a few tools, and only while its lease holds.
- A sub-agent needs a call to the server to get its narrower token. Delegation can still only reduce authority, because the server mints it.
- Every tool call is authorized and audited in one place.
- The claims and the policy function do not depend on the token format, so a later move to Biscuit, should its binding mature, changes only the signing adapter.

## Alternatives considered

- **Biscuit.** Offline attenuation is a better fit for delegation, but the spike's results rule its JavaScript binding out for now. Phase 1 has no sub-agents, so nothing is lost yet.
- **Opaque tokens looked up in the database.** Simple, but a token would have to be stored, if only as a hash, and could not be read without a lookup.
- **OAuth 2.0 token exchange.** Standard, but heavier than one server issuing tokens to its own runners.
- **A separate policy engine such as Cedar.** Strong policy language, but it is not a token format; it could later replace the policy function.
