# 24. Cursor pagination and consistency tokens

- Status: Accepted
- Date: 2026-12-13
- Amended: 2026-12-15, ticket cursors, reads of a single ticket, writes that change nothing, and a ticket's history

## Context

The engineering standards ask for cursor pagination on lists, and for writes to return a consistency token, the position in the event log, that reads and the live feed accept. Listing projects is the first list endpoint, and creating a project is the first write that returns a token. The board loads a list, then opens the live feed (ADR 0023) to keep it current. It needs a position to open the feed at, so that nothing written between the two is missed. The feed resumes after an `after` position for exactly this, but no response has given the board one yet.

## Decision

- **Cursors are opaque.** A list takes `limit` and `cursor` query parameters and answers `{ items, next_cursor }`. Clients send `next_cursor` back unchanged and never build one. It is `null` on the last page. A page reads one row more than it returns, so a full last page still ends with `null`, never with a cursor to an empty page.
- **Limits.** `limit` is a whole number from 1 to 100 and defaults to 50. Anything else gets `400`.
- **What a cursor holds.** A project cursor is base64url (no padding) of `v1:` followed by the ID of the last project on the page. Only an exact round trip is accepted. Anything else gets `400 InvalidCursor`. The version prefix lets a later sort order change the format while old cursors are still read, or refused, on purpose. Cursors are not signed. A cursor someone edits can only change where a list starts inside the caller's own organization, because the query names the organization and row-level security applies.
- **Order.** Projects are listed by ID. Project IDs are UUIDv7, so that is creation order to the millisecond, and within one millisecond it is random but stable. A key-set read, `WHERE org_id = $1 AND id > $2 ORDER BY id LIMIT $3`, is served by the existing `UNIQUE (org_id, id)` index. A project created during paging appears on a later page if its ID sorts after the cursor, and never twice.
- **The consistency token is `Crewboard-Event-Seq`.** A write that appends an event answers with that event's `seq` in this header, and a replay of the write answers with the same value (ADR 0018). It is what the board passes to the live feed as `?after=` (ADR 0023) to receive everything after its own write.
- **A write that changes nothing answers the latest `seq`.** Some writes can find the state already as asked, such as adding a blocker a ticket already waits for, or removing one it does not. They answer `200` as if they had made the change, append no event, and set `Crewboard-Event-Seq` to the `seq` of the organization's latest event, read in the write's transaction. A feed opened after it misses nothing that state depends on, because the event that made it so is at or before that `seq`.
- **Lists return the token too.** Each page of projects carries `Crewboard-Event-Seq`: the `seq` of the organization's latest event, read from the same snapshot as the page. The page runs in one `REPEATABLE READ, READ ONLY` transaction, so the position and the rows agree exactly. The page shows every project whose event is at or before that `seq` and none after it. A feed opened with `?after=` set to it continues exactly where the page ends, with no gap and no duplicate. `withOrgTransaction` takes `access: 'snapshot'` for such reads; writes keep `READ COMMITTED`.
- **Ticket cursors have the same form.** A project's tickets are listed by ID, which is creation order within the project, and a ticket cursor is base64url of `v1:` followed by the ID of the last ticket on the page, with the same exact round trip. The key-set read, `WHERE org_id = $1 AND project_id = $2 AND id > $3 ORDER BY id LIMIT $4`, is served by the index on `(org_id, project_id, id)`; the pull request that added it carries its plan. Both lists build and read cursors through one shared function, so the form cannot drift between them.
- **A single ticket returns the token too.** `GET` one ticket answers with `Crewboard-Event-Seq` read from the same `REPEATABLE READ, READ ONLY` snapshot as the ticket, so the ticket panel can open the live feed after it and miss nothing, as a list page does.
- **A ticket's history is listed newest first, by `seq`.** `GET …/tickets/{ticket_id}/events` answers the events whose stored payload's `ticket_id` is the ticket, as the live feed sends them (ADR 0023). Its cursor has the same form, base64url of `v1:` followed by the `seq` of the last event on the page, in digits with no leading zero, and only an exact round trip is accepted. The next page holds the events before that `seq`. The key-set read, `WHERE org_id = $1 AND payload ? 'ticket_id' AND payload->>'ticket_id' = $2 [AND seq < $3] ORDER BY seq DESC LIMIT $4`, is one backward range of the partial index on `(org_id, (payload->>'ticket_id'), seq) WHERE payload ? 'ticket_id'`; the pull request that added it carries its plan. The index reads the stored payload, not its upcast form, so every version of a ticket event keeps its `ticket_id` key, and an upcaster never renames it. The ticket, its page and `Crewboard-Event-Seq` come from one snapshot, so the panel can open the feed after the page and miss nothing.
- **Reads do not accept the token.** A project and its event commit in one transaction, so once a write has answered, every later read sees it. There is no projection to wait for. When a read is served from a projection that lags the event log, that endpoint accepts the token and waits, as the standards describe, and the waiting gets its own record.

## Consequences

- The board can load a list and open the feed without missing or repeating anything.
- Each page costs one more indexed lookup, of the organization's event head, inside the same transaction.
- Repeatable read takes a snapshot but no locks. Read-only, it cannot fail with a serialization error, so a page never needs retrying.
- A list ordered by anything other than ID needs a new cursor version, holding every column it sorts by.
- Opaque cursors let the format change without breaking clients. Clients cannot jump to a page number, which keyset pagination does not offer anyway.

## Alternatives considered

- **Offset pagination (`?page=3`).** Simple, but a row created or deleted between requests shifts every later page, and deep offsets scan every row they skip.
- **The raw last ID as the cursor.** Equally safe, but clients would start to build cursors themselves, which stops the format from changing.
- **Signed or encrypted cursors.** They would hide the ID, but the ID is already in the page's items, and row-level security already bounds what a cursor reaches.
- **Reading the event position first, then the page, under READ COMMITTED.** It needs no new transaction mode. A project committed between the two statements would be on the page and sent again by the feed. That is harmless but not exact, and the snapshot costs nothing.
- **A `Link` header instead of `next_cursor`.** Standard, but harder for the generated SDK to type than a field in the body.
