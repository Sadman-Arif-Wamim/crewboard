# 23. The live event feed

- Status: Accepted
- Date: 2026-12-11
- Amends: [ADR 0003](0003-postgres-event-log-and-outbox.md)

## Context

The board updates live, and every change is already an event, so the browser receives the organization's events as they are written. ADR 0003 has the outbox dispatcher deliver events to the live feed, but the dispatcher runs in the worker and the browser connects to the server, and with no broker between them (ADR 0003) the worker has no way to hand an event to a server's open connections. ADR 0021 adds that an outbox notification is only a hint, which the feed must never forward without checking its client itself. Browsers open server-sent events with `EventSource`, which reconnects on its own and sends `Last-Event-ID`, but cannot set any other header, and sends nothing to resume from on its first connection.

## Decision

- **The feed reads the event log, not the outbox.** `GET /v1/orgs/{org_id}/events/stream` streams the organization's events as server-sent events. Each event's `id` is its `seq`, and its `data` is the envelope of ADR 0010 as JSON, upcast to its type's latest version. The feed is not an outbox consumer and marks nothing delivered. The organization is named in the path, because `EventSource` cannot send `Crewboard-Org-Id`.
- **One listening connection per server.** Each server process listens on `crewboard_outbox` once, on a connection of its own (ADR 0021), and a hub fans each notification out to that organization's open streams. A reconnect of the listener wakes every stream, to catch events written while it was away.
- **Authorization before every send.** Opening a stream needs a session cookie that signs in a member of the organization: otherwise `401` or `403`, before anything is streamed. After that, a woken stream reads the events after the last one it sent, in a transaction acting for the organization, so row-level security applies. If there are any, it checks again that the session still signs in a member, and only then sends them. A stream whose session or membership has ended is closed, and a notification naming another organization sends a stream nothing. The check repeated during a stream does not count as activity, so an open tab does not keep an unused session from idling out.
- **Resume rules.** A stream starts after `Last-Event-ID` if the request sends one. Otherwise it starts after the `after` query parameter, which a client passes on its first connection, such as the `seq` a page loaded at, so nothing written between that load and the stream opening is missed. Otherwise it starts after the organization's latest event. `Last-Event-ID` wins when both are present, because a browser reconnects to the same URL, which still carries the first `after`. Each must be a whole number, 0 or more, in digits only, or the request gets `400 InvalidFeedPosition`.
- **No gaps or duplicates.** Appends to one organization hold its head row until they commit (ADR 0009), so events commit in `seq` order and a read always sees an unbroken run of them. Each stream reads only after the last `seq` it sent, so a wake that finds nothing new sends nothing, and wakes that arrive during a read make it read once more rather than run a second read beside it.
- **Bounded per stream.** A read takes at most 100 events, and the next is read only once the previous batch has drained to the socket, so a stream holds at most one batch in memory. Each read and check has the request timeout; the stream itself does not.
- **Nothing in between may buffer or transform it.** Responses carry `Content-Type: text/event-stream`, `Cache-Control: no-store` and `X-Accel-Buffering: no`, and are never compressed.
- **Failures end the stream.** A read that fails is logged once as `the live feed could not read events`, and the stream is closed, so the browser reconnects with `Last-Event-ID` and loses nothing. Shutdown closes every stream before the server waits for requests to finish.

## Consequences

- Events reach the browser as soon as they commit, without waiting for the dispatcher, and a stalled dispatcher does not stall the board.
- Every wake costs each stream of the organization a read, and a membership check when there is something to send. This is fine for one server's clients. The read is meant to be served by the `UNIQUE (org_id, seq)` index; the pull request that added it carries its plan.
- A missed notification delays a stream until its organization's next notification or the listener's next reconnect.
- Moving to several server nodes keeps this design: each node listens for itself, until a broker replaces LISTEN/NOTIFY (ADR 0003).

## Alternatives considered

- **Deliver through the outbox dispatcher (ADR 0003 as written).** Needs a channel from the worker to every server, which only a broker would give.
- **Forward the notification's events straight to the clients.** A notification carries only an organization ID, and anyone may send one (ADR 0021); every stream would still have to read and check.
- **Read once per organization and share the batch between its streams.** Fewer reads, but streams sit at different positions after a reconnect, and each still needs its own check. Worth adding if the read cost shows up in load tests.
- **WebSockets.** Two-way, but the feed only flows one way, and server-sent events reconnect and resume on their own.
- **Long polling.** A request per batch of events, and the latency of a round trip after each.
