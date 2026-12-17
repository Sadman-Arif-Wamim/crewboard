# 14. Idempotency keys with stored responses

- Status: Accepted
- Date: 2026-12-04
- Amended by: [ADR 0018](0018-idempotency-scope-locking-and-cleanup.md), [ADR 0031](0031-mcp-server-for-agents.md)

## Context

Runners retry over unreliable networks, browsers resubmit, and agents repeat tool calls. Without protection, a retried request can create a ticket twice or approve a gate twice. Making each endpoint idempotent in its own way leads to inconsistent behaviour and missed cases.

## Decision

Every write endpoint accepts an `Idempotency-Key` header, following the IETF HTTP API working group's draft for that header.

- The server stores the organization, the key, a fingerprint of the request (method, path and body hash), the response status and the response body, in the same transaction as the write.
- A repeat with the same key and the same fingerprint returns the stored response, marked with an `Idempotent-Replayed: true` header.
- The same key with a different fingerprint returns `422`.
- A repeat that arrives while the first request is still running returns `409`.
- Keys expire after 24 hours.
- The SDK and the runner generate keys automatically. An agent's MCP tool call gets a key derived from its run and its tool-call ID.

## Consequences

- Retries are safe end to end, from the browser and the runner down to the database.
- Every write pays for one more row; a cleanup job removes expired keys.
- Large responses are stored by reference rather than inline, to keep the table small.

## Alternatives considered

- **Natural idempotency designed per endpoint.** Inconsistent, and easy to forget on a new endpoint.
- **Deduplicating only in event consumers.** Protects downstream systems, but clients still cannot tell whether their request took effect.
