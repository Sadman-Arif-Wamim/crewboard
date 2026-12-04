# 9. A tamper-evident event log

- Status: Accepted
- Date: 2026-12-04

## Context

The event log is crewboard's audit trail: who approved a plan, which agent changed which ticket, which human merged what. When agents act on a team's code, being able to prove that history has not been altered matters. Database permissions stop the application from editing events, but not someone with direct database access.

## Decision

Each organization's events form a **hash chain**.

- An `org_event_heads` row per organization holds the last sequence number and the last hash.
- Appending an event locks that row, assigns the next gapless sequence number, and stores `hash = SHA-256(previous hash || canonical event)`, where the event is serialized with the JSON Canonicalization Scheme (RFC 8785) so the bytes are stable.
- Events are appended only through the event store in `packages/db`, never with a direct insert.
- A nightly job recomputes every chain and raises an alert on the first mismatch.
- Event payloads hold IDs, not personal data. Names and emails live in tables that can be erased, so a user's deletion request under Quebec's Law 25 never requires rewriting history.

## Consequences

- Any edit, deletion or reordering of past events is detected.
- Per-organization sequence numbers double as consistency tokens for read-your-writes and as resume positions for the live feed.
- Appends within one organization are serialized by the head-row lock. Throughput per organization is bounded, and load tests measure the bound; different organizations append in parallel.
- Canonical serialization becomes part of the event contract and must never change silently.

## Alternatives considered

- **Trusting database permissions alone.** Stops the application, not an operator or an attacker with database access.
- **Merkle trees over batches.** Allows cheaper proofs for single events, at more complexity than v1 needs; a later phase can add them on top of the chain.
- **Publishing chain heads externally.** Anchoring the latest hash somewhere public would protect against rewriting the whole chain. Deferred to phase 3.
