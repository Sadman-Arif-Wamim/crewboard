# 23. The live event feed

- Status: Accepted
- Date: 2026-12-11
- Amends: [ADR 0003](0003-postgres-event-log-and-outbox.md)
- Amended: 2026-12-16, the web client resumes with `after` and schedules its own reconnects
- Amended: 2026-12-19, a job's progress streams through the same limits ([ADR 0038](0038-members-read-run-progress.md))
- Amended: 2026-12-31, the feed goes past events its server does not know ([ADR 0059](0059-members-roles-and-leaving.md))

## Context

The board updates live, and every change is already an event, so the browser receives the organization's events as they are written. ADR 0003 has the outbox dispatcher deliver events to the live feed, but the dispatcher runs in the worker and the browser connects to the server, and with no broker between them (ADR 0003) the worker has no way to hand an event to a server's open connections. ADR 0021 adds that an outbox notification is only a hint, which the feed must never forward without checking its client itself. Browsers open server-sent events with `EventSource`, which reconnects on its own and sends `Last-Event-ID`, but cannot set any other header, and sends nothing to resume from on its first connection.

## Decision

- **The feed reads the event log, not the outbox.** `GET /v1/orgs/{org_id}/events/stream` streams the organization's events as server-sent events. Each event's `id` is its `seq`, and its `data` is the envelope of ADR 0010 as JSON, upcast to its type's latest version. The feed is not an outbox consumer and marks nothing delivered. The organization is named in the path, because `EventSource` cannot send `Crewboard-Org-Id`.
- **One listening connection per server.** Each server process listens on `crewboard_outbox` once, on a connection of its own (ADR 0021), and a hub fans each notification out to that organization's open streams. A reconnect of the listener wakes every stream, to catch events written while it was away.
- **Authorization before every send.** Opening a stream needs a session cookie that signs in a member of the organization: otherwise `401` or `403`, before anything is streamed. After that, a woken stream reads the events after the last one it sent, in a transaction acting for the organization, so row-level security applies. If there are any, it checks again that the session still signs in a member, and only then sends them. A stream whose session or membership has ended is closed, and a notification naming another organization sends a stream nothing. The check repeated during a stream does not count as activity, so an open tab does not keep an unused session from idling out.
- **Resume rules.** A stream starts after `Last-Event-ID` if the request sends one. Otherwise it starts after the `after` query parameter, which a client passes on its first connection, such as the `seq` a page loaded at, so nothing written between that load and the stream opening is missed. Otherwise it starts after the organization's latest event. `Last-Event-ID` wins when both are present, because a browser reconnects to the same URL, which still carries the first `after`. Each must be a whole number, 0 or more, in digits only, or the request gets `400 InvalidFeedPosition`.
- **No gaps or duplicates.** Appends to one organization hold its head row until they commit (ADR 0009), so events commit in `seq` order and a read always sees an unbroken run of them. Each stream reads only after the last `seq` it sent, so a wake that finds nothing new sends nothing, and wakes that arrive during a read make it read once more rather than run a second read beside it.
- **Heartbeats.** Every `CREWBOARD_FEED_HEARTBEAT_INTERVAL_MS` (15 seconds by default, at most 60) a stream sends a comment line, which clients ignore and which keeps proxies from closing an idle connection. In the same tick it checks again that its session still signs in a member, even with nothing to send, and reads anything after the last event it sent, as a wake would. A heartbeat during a read makes that read run once more, with the check, rather than run beside it. Each stream's first heartbeat comes at a random point within the interval, so streams that reconnect together after a restart do not all check at the same moment.
- **Bounded per stream.** A read takes at most 100 events. A stream writes them until its client holds `CREWBOARD_FEED_MAX_BUFFERED_BYTES` unsent (256 KiB by default, never below Node's 16 KiB write high-water mark), then writes nothing more, heartbeat comments included, until the client reads. A client that has not read within `CREWBOARD_FEED_DRAIN_TIMEOUT_MS` (10 seconds) is closed as a slow client, and its buffer dropped. It reconnects with `Last-Event-ID` and loses nothing. Each read and check has the request timeout; the stream itself does not.
- **Shared database slots.** A server's streams together run at most `CREWBOARD_FEED_MAX_CONCURRENT_READS` reads and checks at once (4 by default), leaving at least one of the pool's connections for requests. The rest wait their turn, in order, and a stream whose client leaves stops waiting. A read's timeout starts once it has a slot, so a burst, such as every stream catching up after the listener reconnects, slows streams down rather than failing them.
- **Nothing in between may buffer or transform it.** Responses carry `Content-Type: text/event-stream`, `Cache-Control: no-store` and `X-Accel-Buffering: no`, and are never compressed.
- **Failures end the stream.** A read that fails is logged once as `the live feed could not read events`, and the stream is closed, so the browser reconnects with `Last-Event-ID` and loses nothing. Shutdown closes every stream before the server waits for requests to finish.
- **Alerts.** The server has no metrics endpoint yet (ADR 0022), so the feed's failure modes are logged:
  - A slow client's close is logged at `warn` as `live feed closed` with reason `slow client`. A few are normal on poor networks.
  - A read or check that waited for a slot at least as long as the request timeout is logged at `warn` as `the live feed waited long for a database connection`, at most once a minute, with the number of such waits since the last line. Operators alert when it appears in 3 consecutive minutes: the feed needs more slots, or the server more connections or nodes.
  - Operators alert when `the live feed could not read events` is logged more than 5 times in 5 minutes.

## Amendment, 2026-12-16: the web client owns its resume position

A browser reconnects a dropped stream to the same URL, which still carries the `after` of the page load, and resumes only through `Last-Event-ID`. Wherever that header is lost, by a proxy or by test interception, every reconnect replays everything since the page loaded. The board's browser tests showed exactly that: under Playwright's request interception, each reconnect arrived without `Last-Event-ID` and was sent the same event again.

So the web client owns its resume position. When a stream drops, it closes it and opens a new one with `after` set to the last event it received, after a backoff that starts at 1 second, doubles with each drop in a row up to 30 seconds, has jitter, and starts over once a stream opens. Its other rules are unchanged: a long gap still reads the board again, and a refused stream still backs off and reads the board. The server still accepts `Last-Event-ID`, which wins over `after` as above, and still sends `retry`, for other clients.

## Consequences

- Events reach the browser as soon as they commit, without waiting for the dispatcher, and a stalled dispatcher does not stall the board.
- Every wake costs each stream of the organization a read, and a membership check when there is something to send. Every heartbeat costs each stream a read and a check, whatever it sends: with the default interval, a server with 1,500 open streams runs about 200 short queries a second for them. The shared slots keep that from crowding out requests. The read is meant to be served by the `UNIQUE (org_id, seq)` index; the pull request that added it carries its plan.
- A missed notification delays a stream by at most one heartbeat interval, and a session or membership that ends is noticed within one interval, even on a stream with nothing to send.
- A client too slow for its organization's events keeps reconnecting and being closed. It still never misses an event, and it never holds more than the byte cap of the server's memory.
- Moving to several server nodes keeps this design: each node listens for itself, until a broker replaces LISTEN/NOTIFY (ADR 0003).

## Alternatives considered

- **Deliver through the outbox dispatcher (ADR 0003 as written).** Needs a channel from the worker to every server, which only a broker would give.
- **Forward the notification's events straight to the clients.** A notification carries only an organization ID, and anyone may send one (ADR 0021); every stream would still have to read and check.
- **Read once per organization and share the batch between its streams.** Fewer reads, but streams sit at different positions after a reconnect, and each still needs its own check. Worth adding if the read cost shows up in load tests.
- **One heartbeat timer for the whole server.** Fewer timers, but every stream would check access at the same moment, a burst the shared slots would then have to absorb each interval.
- **Close a client as soon as it holds the byte cap unsent.** Simpler, but a client on a slow link that is reading would be closed by one large backlog.
- **WebSockets.** Two-way, but the feed only flows one way, and server-sent events reconnect and resume on their own.
- **Long polling.** A request per batch of events, and the latency of a round trip after each.
