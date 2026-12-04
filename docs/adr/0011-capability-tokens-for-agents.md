# 11. Capability tokens for agents

- Status: Proposed
- Date: 2026-12-04

## Context

Agents are untrusted. They run on users' machines and read untrusted input such as ticket text and repository files, so prompt injection is expected. Their authority must be narrow (one ticket, a fixed tool list), short-lived, checked on every call and auditable. From phase 2, a runner may hand part of a task to a sub-agent, which must receive strictly less authority than its parent.

## Proposed decision

Use **Biscuit** tokens as each run's capability.

- The server mints a token per run. It is signed with the server's private key and states the organization, project, ticket, run, fencing token (ADR 0008), allowed tools and expiry.
- Any holder can **attenuate** a token by appending a block that only narrows it, for example a read-only copy for a sub-agent. Attenuation needs no call to the server, and a token can never be widened.
- The MCP server authorizes every tool call by running the token through a policy that names the tool and the resource, and records the decision in the event log.

The JavaScript binding, `@biscuit-auth/biscuit-wasm`, is still in beta. Phase 1 starts with a time-boxed spike to measure verification latency, check that it runs on Node.js 26, and review its maintenance. The decision is accepted or replaced based on that spike.

## Fallback

Short-lived JWTs signed with EdDSA, carrying the same claims, checked by the same policy function on the server. They give up offline attenuation: a sub-agent then receives a fresh, narrower token minted by the server.

## Consequences

- A leaked agent token is useful only for one ticket, a few tools and a few minutes.
- Delegation to sub-agents can only ever reduce authority.
- Every tool call is authorized and audited in one place.
- Either option keeps the same claims and policy function, so switching later changes only the token format.

## Alternatives considered

- **Opaque tokens looked up in the database.** Simple, but needs a database read on every tool call and cannot be attenuated.
- **OAuth 2.0 token exchange.** Standard, but heavier than one server issuing tokens to its own runners.
- **A separate policy engine such as Cedar.** Strong policy language, but it is not a token format; it could later replace the policy function behind either option.
