# 17. The event hash format

- Status: Accepted
- Date: 2026-12-05

## Context

ADR 0009 chains each organization's events with `hash = SHA-256(previous hash || canonical event)` and says the canonical serialization must never change silently. It leaves open exactly which fields are hashed, in what form, and what the first event chains from. Those choices are permanent: changing any of them would make every stored chain fail to verify.

The verifier recomputes hashes from what Postgres returns, not from what the writer held in memory, so the format must also survive a round trip through `jsonb` and `timestamptz` unchanged.

## Decision

- The hashed value is a JSON object with exactly the envelope fields of ADR 0010, named in snake case: `id`, `org_id`, `seq`, `type`, `version`, `occurred_at`, `actor`, `trace_id` and `payload`.
- `occurred_at` is an ISO 8601 string in UTC with exactly three fractional digits, such as `2026-12-05T14:03:07.120Z`. The `events` table only accepts whole milliseconds, so the stored value is exactly the hashed one.
- `actor` is `{"kind": "user", "user_id": ...}` or `{"kind": "system", "component": ...}`. New kinds may be added; existing ones never change.
- The object is serialized with the JSON Canonicalization Scheme (RFC 8785) and encoded as UTF-8.
- The first event of an organization chains from 32 zero bytes.
- The event store refuses, with an `InvalidEvent` error, any value that `jsonb` would not return unchanged: strings or keys containing U+0000, lone UTF-16 surrogates, non-finite numbers, values that are not plain JSON, and nesting deeper than 64 levels.
- `packages/db` pins the format with golden test vectors: the RFC 8785 examples and fixed event hashes. A property test appends random payloads through real Postgres and verifies the chain after each one.

## Consequences

- Any reader with the RFC 8785 rules and SHA-256 can verify a chain without crewboard's code.
- A golden test that fails means a change would break stored chains. The fix is to revert the change, never to update the expected values.
- Numbers keep the precision of IEEE 754 doubles, the JSON number range that RFC 8785 covers. A payload that needs more, such as a large counter, stores it as a string.

## Alternatives considered

- **Hashing the bytes sent to Postgres rather than a canonical form.** Simpler to write, but `jsonb` reorders keys and normalizes whitespace, so the verifier could not recompute the hash from stored rows.
- **Storing the canonical bytes alongside the row and hashing those.** Verification would then check a copy, not the data that projections and the audit view actually read.
- **A binary encoding such as CBOR.** More compact, but harder to inspect, and it would need a new dependency.
