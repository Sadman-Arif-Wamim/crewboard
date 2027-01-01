# 60. Inviting people with a link

- Status: Accepted
- Date: 2026-12-31
- Amends: [ADR 0020](0020-passkeys-for-sign-in.md), [ADR 0041](0041-hardening-limits-headers-roles-and-trace-context.md), [ADR 0059](0059-members-roles-and-leaving.md)

## Context

Nobody could join an organization that existed already. crewboard sends no email and knows no addresses, so an invite has to be a link that an admin passes on.

Whoever holds such a link gets in, so it is a secret. Answers of writes are stored for 24 hours ([ADR 0014](0014-idempotency-keys-with-stored-responses.md)), and nothing that lets someone in may be stored ([ADR 0030](0030-delivering-capability-tokens.md) decided the same for agents). And whoever opens the link has named no organization, so row-level security shows them nothing.

## Decision

**The admin's browser makes the link, and the server never holds one that works.** The browser makes a token of 32 random bytes and sends only its SHA-256 hash. The link is shown once. Opening a link and joining both send the token itself, in the request's body, and the server hashes it at once. A hash sent in the token's place is hashed again and finds nothing, so a copy of the database lets nobody in.

**The token sits after `#` in the link,** the part that browsers do not send. The page `/join` moves it into the tab's storage and replaces the address without it. There it survives a reload and a sign-up. It is gone after joining or saying no, and when the tab closes.

**A link lets one person join, as a member.** It works for 7 days, and any admin can revoke it. An organization has at most 20 open ones, which only its admins can list.

**Opening a link changes nothing.** The page names the organization and who invited, and joining takes a click. Someone signed in sees as whom they join and can switch account first. Someone who is a member already is told so, and the link stays unused.

**A new person gets no organization of their own.** `POST /v1/auth/sign-up/invite` makes the account, the session and the membership in one transaction. If any of it fails, there is no account and the link still works. A repeat after a lost answer gets `409 PasskeyAlreadyRegistered`, as every sign-up does.

**Every link that does not work gets one answer,** `404 InviteNotUsable`, whether it is wrong, used, revoked or expired. It names no organization. Only the person who used a link finds it again, so their repeated request is answered like the first.

**An admin's open invites end with their role.** Demoting or removing them revokes the invites in the same transaction, and so does stepping down or leaving. Otherwise they could come back with one. Joining also checks that whoever invited is an admin at that moment.

### Locks

Joining changes the members, so it takes the locks of ADR 0059:

1. The request's idempotency key, for making and revoking. Joining has none.
2. The organization's row, `FOR NO KEY UPDATE`.
3. The invite and the memberships, read in later statements. The invite's row needs no lock of its own, because whatever changes an invite holds the organization's row first. The update still names only an unused, unrevoked invite, and fails if there is none.
4. The new person, their passkey and session, the invite's use, the membership.
5. The event log's head, last.

So of two people with one link, one joins. Joining against a revoke, or against the removal of whoever invited, is decided by which came first.

### Finding an invite before an organization is known

The lookup sets the token's hash for its transaction, as `crewboard.invite_token_hash`. Two policies, for `SELECT` only, then show the one invite with that hash, while it is unused and not revoked, and the organization it is for. The transaction is read-only. For someone signed in it also sets who they are, which shows their own memberships as ADR 0020 describes, and nothing else of any organization. Joining runs in a transaction of the organization that the lookup found, and reads the invite again under the lock.

### Endpoints

| Endpoint                                | Who              | Writes go through |
| --------------------------------------- | ---------------- | ----------------- |
| `GET`, `POST /v1/orgs/{org_id}/invites` | Admins           | `writeRoute`      |
| `DELETE /v1/orgs/{org_id}/invites/{id}` | Admins           | `writeRoute`      |
| `POST /v1/invite/lookup`                | Anyone           | `preAuthRoute`    |
| `POST /v1/auth/sign-up/invite`          | Anyone           | `preAuthRoute`    |
| `POST /v1/invite/accept`                | Anyone signed in | `personRoute`     |

Opening links and accepting them share 30 requests per 10 minutes for each client address. A sign-up with a link counts with the other sign-ups.

There are three new events: `invite.created`, `invite.revoked` and `invite.accepted`, which `member.added` follows. They hold IDs only.

## Upgrading

1. Run the migrations.
2. Upgrade the worker, which stops at event types it does not know.
3. Upgrade the servers.

A server of the release before knows no invites, so it leaves them open when it demotes or removes an admin. The check on joining covers this. Such an invite works again if that person is made an admin again within its 7 days, until someone revokes it.

## Consequences

- Whoever opens a link first can join with it. The admin has to send it to the right person, by a way they trust.
- The browser's own list of visited pages may keep the address that was opened, token included. The page cannot remove it from there. Once used, the link is worth nothing.
- The server cannot tell whether a token was random. A client other than the web app has to see to that itself.
- The live feed shows every member the events of invites, and so their IDs and who made them. It shows no link.
- Invites that ended stay in the table. Nothing cleans them up yet.
- The limits are counted in each server process, as ADR 0041 says of all of them.
- If a link ends while a new person makes their passkey, that passkey belongs to no account. The page checks the link right before, and says so if it happens.

## Alternatives considered

- **The server makes the token and returns it.** The answer would be stored for replay, or left out of the idempotency records as an exception.
- **The token in the link's path or query.** It would reach the logs of servers and proxies.
- **Sending the hash to join.** Whoever read the table could join.
- **A role in the invite.** An admin can make someone an admin once they have joined. A leaked link then never makes one.
- **A function with the owner's rights for the lookup.** It works, but a policy keeps every read under row-level security.
- **Telling a used link from an expired one.** It helps a little, and tells whoever guesses or finds a link more than they need.
