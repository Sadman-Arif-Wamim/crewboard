# 3. Postgres as the only database, with an event log and a transactional outbox

- Status: Accepted
- Date: 2026-12-04
- Amended by: [ADR 0023](0023-live-event-feed.md)

## Context

crewboard needs current state (tickets, runs, gates), a full history for the audit log and board replays, a live feed for the browser, reliable delivery of events to webhooks and to the workflow engine, and text search. It must run on one small free server, so every extra service has a real cost.

## Decision

Postgres is the only database in v1.

- Relational tables hold current state and are the source of truth.
- Every change also inserts a row into an append-only `events` table and a row into an `outbox` table, in the same transaction as the change. The application's database role cannot update or delete events.
- A dispatcher reads the outbox and delivers each event at least once to the live feed, webhooks and Temporal. Consumers ignore event IDs they have already processed.
- Postgres LISTEN/NOTIFY tells server instances that new events exist, while there is a single server node.
- Every table carries `org_id`, enforced by row-level security.
- Full-text search uses Postgres in English and French. `pgvector` is added in phase 3 for similar-ticket search.

## Consequences

- One system to run, back up and monitor.
- No event can be lost between a state change and its delivery, and no event is published for a change that rolled back.
- Consumers must be idempotent, because delivery is at least once.
- The outbox dispatcher is a new component to monitor; its lag is a key metric.
- Moving to more than one server node needs a message broker; that switch gets its own record.

## Alternatives considered

- **Full event sourcing.** Rebuilding state from events gives replay for free, but makes every change to the data model a migration of history. The event log gives audit and replay without that cost.
- **Kafka or NATS from the start.** An extra service with no benefit at v1's scale.
- **A separate search engine.** Postgres full-text search covers tickets and specs at this size.
