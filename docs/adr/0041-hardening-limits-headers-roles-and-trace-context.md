# 0041. Rate limits, security headers, roles and incoming trace context

- Status: Accepted
- Date: 2026-12-20
- Amended by: [ADR 0059](0059-members-roles-and-leaving.md), admins change roles, and `owner` is gone from the database's constraint
- Amended by: [ADR 0060](0060-invites-by-link.md), invites add members, with a rate limit of their own
- Amends: [ADR 0020](0020-passkeys-for-sign-in.md), [ADR 0026](0026-runner-pairing.md), [ADR 0039](0039-one-trace-per-run.md)

## Context

Four gaps were left open: sign-in and the API had no rate limits, only the board's files carried security headers, any member could approve or revoke a runner, and anyone who sent a `traceparent` chose the trace their request joined.

## Decision

**Rate limits** use the sliding-window limiter that pairing and the MCP server already use. Each refusal is a `429` with `Retry-After`.

| What                                               | Counted by     | Allowance        |
| -------------------------------------------------- | -------------- | ---------------- |
| The four sign-up and sign-in requests, together    | Client address | 30 in 10 minutes |
| Pairing requests (ADR 0026)                        | Client address | 10 in 10 minutes |
| Requests with a session, opening a stream included | Session        | 600 a minute     |
| MCP messages (ADR 0031)                            | Run            | 300 a minute     |

A session is counted only once it is known to sign someone in, so made-up cookies take no room. A stream's own access checks are not counted.

**The client address is the direct peer's,** unless that peer is listed in `CREWBOARD_TRUSTED_PROXIES` (IP addresses or CIDR ranges, empty by default). Then it is the right-most address in `X-Forwarded-For` that is not itself listed. From any other peer the header is ignored, since anyone can send it.

**Every response carries** `Content-Security-Policy` (everything from `'self'`, no inline scripts, `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. `Strict-Transport-Security` is sent when every allowed origin is https. It comes from configuration, not the request, because TLS usually ends at a proxy. The session cookie is unchanged (ADR 0020).

**Members are `admin` or `member`.** The person who creates an organization is its first admin. Only admins approve or revoke runners; the server answers a member `403 AdminRequired`, and the board does not offer them the actions. Rows and events that say `owner`, from before this record, are read as `admin`. No event changes shape.

**An HTTP request never continues its caller's trace.** Its span starts a new trace and links to the caller's. Once a runner has authenticated, its work runs under a second server span, `runner.request`, inside the trace it sent, linked to the request's span. MCP calls still continue the trace in `_meta`, after their capability token is checked (ADR 0031), and the worker and outbox are unchanged.

## Consequences

- **Limits are kept in each server process's memory.** Phase 2 runs several replicas, where each allows the full amount and a restart forgets. A shared store has to replace the limiter then.
- A proxy that is not listed makes all its clients share one address's allowance. A listed proxy must append to `X-Forwarded-For`.
- People behind one NAT share the sign-in allowance.
- Changing roles came with ADR 0059, and adding members with ADR 0060.
- The `owner` value stays in the database's constraint until a later contract migration.
- A runner's HTTP span and its authentication queries are in a trace of their own, joined to the run's by a link.

## Alternatives considered

- **Fastify's `trustProxy`** changes `request.ip` for everything and reads other forwarded headers too; only rate limits need the address.
- **Trusting runner credentials before the request span starts,** from a cache of those recently verified: the HTTP span would continue the trace, but not on a replica that has not yet seen the runner.
- **A rate limit library with a shared store:** needs a service Phase 1 does not run.
