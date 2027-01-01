# 59. Members, their roles, and leaving

- Status: Accepted
- Date: 2026-12-31
- Amended by: [ADR 0060](0060-invites-by-link.md), admins invite people with a link, and accepting one is a second write of `personRoute`
- Amends: [ADR 0020](0020-passkeys-for-sign-in.md), [ADR 0023](0023-live-event-feed.md), [ADR 0041](0041-hardening-limits-headers-roles-and-trace-context.md)

## Context

An organization's people could not be listed, given another role or removed. History could name nobody but the reader. Signing out was a write that needed an organization, so someone in none could not do it. And a server stopped at any event type it did not know, so every new type meant upgrading all servers at once.

An organization without an admin can never get one again, because only admins make admins. Two admins may demote or remove each other at the same moment.

## Decision

**Admins change roles and remove members. Everyone reads the list and may leave.** [Members and roles](../members-and-roles.md) lists what each role may do. An organization always keeps at least one admin: losing the last one is refused with `409 LastAdmin`.

**Every change of the members is decided under one lock.** A transaction takes, in this order:

1. The request's idempotency key, as every write does.
2. The organization's row, `FOR NO KEY UPDATE`.
3. The memberships, read in later statements, which see what the transaction before it committed.
4. The event log's head, last, as every write does.

So two changes of one organization run one after the other. The second is judged by what the first left: an admin who was just demoted gets `403 AdminRequired`.

The lock is not a plain `FOR UPDATE`. Whoever holds the event log's head may be about to insert a row that refers to the organization, which `FOR UPDATE` would keep out while it waits for that same head: a deadlock. Changing the agent profile had this fault, and it now takes the same lock. Pairing a runner takes it too. It never waits for the head, but its lock held up other writes, and it needs no sign-in.

**A change counts from the person's next request.**

| What is running                          | What happens                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------- |
| A request already let in                 | It finishes with the rights it had, within the request timeout               |
| A change of the members already let in   | It is judged again under the lock                                            |
| The upload of a repository               | Membership is checked again once the file is here, before anything is stored |
| A download that has started              | It finishes                                                                  |
| The live feed and a run's progress       | They close before they send the event of the removal                         |
| Runs, plans and tickets the person began | They go on, since they belong to the organization                            |

If the wake-up for the removal is lost, a feed closes at its next heartbeat. That is 15 seconds later by default and 60 at the highest setting, plus the time of one access check. A change of role closes no feed, since both roles see the same events.

**Runners stay paired when the person who approved them leaves.** They belong to the organization. The list of runners says who approved each, and the dialog that removes someone names theirs and links to where they are revoked.

**History names people, by the organization's own two lists.** Events go on holding IDs only. `GET …/members` lists who is there, and `GET …/former-members` who left, with a copy of the name they had then. Someone who joins again is a member only: a database trigger deletes their entry, whichever way they join. Nobody can look up a person outside their own organizations.

**Signing out acts for a person, not an organization.** `personRoute` registers such writes from a fixed allowlist. It holds sign-out, and since ADR 0060 accepting an invite. It needs a session and, from a browser, an allowed `Origin`. It keeps no idempotency record, because doing either twice does nothing more. The headers that older clients send are accepted and not used.

**A server goes on past an event it does not know,** whether its type or its version is new:

- The live feed leaves it out and moves on.
- A ticket's history marks it with `is_known: false` and an empty payload, and the web app says only that something happened.
- The worker still stops there. It acts on events, and going past one would lose work.
- A known event with a damaged payload is an error everywhere, as before.

**`owner` is gone from the memberships, not from the events.** ADR 0041 reads the old role as admin. A contract migration now makes those rows admins and narrows the constraint. It stops if row-level security could hide rows from its role. `member.added` keeps its version and still accepts `owner`, so stored events stay readable.

There are two new events, `member.role_changed` and `member.removed`. They hold IDs and a role. Whether someone left or was removed shows in who caused it.

## Upgrading

1. Run the migrations.
2. Upgrade the worker.
3. Upgrade all servers together, with the web app.

**The worker goes first** because one of the release before stops at an event type it does not know, as [ADR 0058](0058-writing-tickets-by-hand.md) describes.

**The servers go together this one last time for the feed's sake.** Those of the release before do not go past unknown events yet, so once a role changes or someone is removed, that organization's live feed fails there. Going back to the older worker or servers after such an event brings the same fault.

From the next release on, an older server goes on past new events, so servers can be upgraded one by one as far as events are concerned. The worker still goes first. A new kind of actor on an event is not covered: a server that does not know it still fails there.

## Consequences

- Someone who leaves their last organization can sign in, sees a page that says so, and can sign out. They can join another with an invite's link (ADR 0060), and cannot start one of their own from there yet.
- A name in history is today's name for members, and the last one known here for those who left. Names are not unique.
- Changes of members, engines and pairings of one organization wait for each other. They are rare.

## Alternatives considered

- **Counting admins without a lock.** Two transactions would each still see the other admin.
- **A constraint or trigger that counts admins.** It needs the same lock to be right, and gives a worse answer.
- **Locking the admins' membership rows.** Two changes could lock them in different orders, and a new admin's row would not be among them.
- **Revoking the runners of a person who leaves.** It would stop other people's work without anyone asking for it.
- **Names in events.** They could never be corrected or erased, because events are chained by their hashes.
- **A new version of `member.added` without `owner`.** Servers of the release before could not read any new sign-up.
