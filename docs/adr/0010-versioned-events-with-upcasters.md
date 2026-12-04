# 10. Versioned events with upcasters

- Status: Accepted
- Date: 2026-12-04

## Context

Events are stored forever and are hash-chained (ADR 0009), so they can never be rewritten. Yet the shape of an event will change as the product grows. Readers (projections, webhooks, the audit view, replays) must keep working on events written years earlier.

## Decision

- Every event has an envelope: `id`, `org_id`, `seq`, `type`, `version`, `occurred_at`, `actor`, `trace_id` and `payload`.
- Each `(type, version)` pair has a Zod schema in `packages/domain`. Writers always write the latest version.
- Changing a payload's shape means adding a new version and an **upcaster**, a pure function from version N to version N+1. Readers run the chain of upcasters and always see the latest version.
- Every upcaster is tested against stored golden fixtures of the old version.
- Webhook subscriptions name the event version they expect, so external consumers are never broken by a new version.

## Consequences

- History stays readable forever without rewriting a single stored byte.
- Old schemas and upcasters stay in the code permanently. That cost is small and explicit.
- Upcasting on read costs a few function calls per event, which is negligible next to I/O.

## Alternatives considered

- **Migrating stored events in place.** Breaks the hash chain and risks corrupting history.
- **Unversioned JSON payloads.** Readers drift from writers silently until something breaks in production.
