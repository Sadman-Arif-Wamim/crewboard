# 21. Delivering the outbox

- Status: Accepted
- Date: 2026-12-10

## Context

ADR 0003 writes an outbox row with every event and has a dispatcher deliver each event at least once. It leaves open what a delivery is, how order survives a crash, how two dispatchers stay out of each other's way, and how the dispatcher finds work when row-level security shows the application only one organization at a time. Several events appended in one transaction share their outbox `created_at`, so that column cannot order them.

## Decision

- **Consumers.** An outbox consumer receives the organization's transaction and the event, upcast to its type's latest version. It must be idempotent by event ID. Its database effects go through that transaction; effects outside the database happen before it returns.
- **Batches.** A batch is one transaction for one organization. It reads up to a batch size of undelivered events, ordered by the events' `seq`, and hands each one to every consumer in turn. An event is marked delivered (`outbox.delivered_at`) in the same transaction as its consumers' effects.
- **Failures.** Each event runs inside a savepoint. If a consumer throws, only that event is rolled back: the events before it are committed, and the batch stops, so no event is ever skipped. The batch reports the failed event and consumer to its caller, which retries the organization later. A crash or abort rolls back the whole batch, and its events arrive again, in order.
- **One dispatcher per organization.** A batch first takes `pg_try_advisory_xact_lock(21, hashtext(org_id))`. If another dispatcher holds it, the batch returns at once and delivers nothing, while other organizations keep flowing. The two-integer key space never overlaps the single-bigint keys of idempotency records and migrations (ADR 0018). The class `21` is reserved for the outbox.
- **Finding work.** `public.crewboard_outbox_backlog(max_orgs)` lists organizations with undelivered events and when their oldest was queued, oldest first. Like the idempotency cleanup function, it is `SECURITY DEFINER`, pins its `search_path`, refuses to run if its owner is subject to row-level security, and only `crewboard_app` may run it. It returns organization IDs and times, never an event.
- **Running the dispatcher.** The worker runs a loop that reads the backlog, then delivers one batch per organization per round, oldest backlog first, and polls again after an interval unless a batch came back full. Organizations are served one after another, each batch with a timeout. An organization whose batch fails or throws backs off on its own, with exponential backoff and jitter, and each failure is logged once, so it never holds back the others. On shutdown the loop starts no new batch and lets the one in flight run until a drain deadline shorter than the worker's shutdown timeout, then aborts it; the batch rolls back and is delivered again later. With no consumer registered, the worker logs that the dispatcher is idle and does not start the loop, so no event is marked delivered that nothing received.
- **Waking the dispatcher.** An `AFTER INSERT` trigger on `outbox` sends `NOTIFY crewboard_outbox` with the organization's ID as the payload. Postgres sends it only when the transaction commits, and folds identical ones in a transaction into one. The worker listens on a connection of its own, outside the pool, which is always closed rather than reused. A notification starts the next round at once; a lost connection is replaced at once, failed connects are retried with backoff, and every reconnect starts a round, to catch events written while it was away. Polling stays as the fallback, so a missed notification only adds up to one poll interval of delay. The listening connection uses TCP keepalive so a peer that vanished without closing it is noticed, and polling covers whatever keepalive misses.
- **Notifications are hints.** Any role can notify any channel, and the payload says only that an organization may have new events. Nothing acts on a payload without reading what is actually there. In particular, the live feed (P1-07) must never forward a notification to a client without its own authorization check of that client against the organization.
- **Lag.** The gauge `crewboard.outbox.lag_seconds`, exported as `crewboard_outbox_lag_seconds`, is how long the oldest undelivered event has waited, or 0 when none is waiting. `public.crewboard_outbox_lag_seconds()` measures it in Postgres, against `clock_timestamp()`, the clock that set `created_at`, so no other machine's clock is involved. Like the backlog function it runs as its owner and returns one number. It is read on every scrape, not taken from the loop, so it keeps rising if the dispatcher stalls or dies, and a failed reading leaves the gauge out of that scrape. It has no organization label. The worker registers it only while the dispatcher runs. Operators alert when it stays above 60 seconds for 5 minutes.
- **Least privilege.** `crewboard_app` may update `outbox.delivered_at` and no other column, and still cannot delete outbox rows.

## Consequences

- A crash never loses or reorders an organization's events. It only redelivers, which idempotent consumers absorb.
- An event that always fails holds back its organization, by design, until it is fixed. It never holds back other organizations.
- A consumer with effects outside the database may repeat them after a crash. Those effects carry their own idempotency key (architecture rule 6).
- A consumer added later receives events from the moment it is registered. It reads earlier history from the event log, not from the outbox.
- Delivered rows stay in the table. Removing them is a follow-up, done by a cleanup function like the idempotency one.
- The backlog function is the second place that reads across organizations, and changes to it need the same care as a change to the policies.

## Alternatives considered

- **Order by `outbox.created_at`.** Events from one transaction share a timestamp, so their order would be undefined.
- **Roll back the whole batch on a consumer failure.** Simpler, but every event before the failure would be redelivered on each retry.
- **`FOR UPDATE SKIP LOCKED` on outbox rows.** Lets two dispatchers take different rows of the same organization, which reorders its events.
- **Delete rows once delivered.** Keeps the table small, but leaves no record of when an event was delivered, which the lag metric and debugging need.
- **Sending the notification from the event store.** The append is a single statement, and a `pg_notify` in it that nothing references would never run, so every append would need a second round trip. A trigger costs nothing extra and also covers any later writer of outbox rows.
- **A heartbeat query on the listening connection.** It would notice a dead connection sooner than keepalive, at the cost of a query every few seconds; polling already bounds the delay.
- **A row-level security policy that shows `crewboard_app` every organization's outbox rows.** It would let the application read other organizations' queued events.
