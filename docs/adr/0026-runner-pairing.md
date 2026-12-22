# 26. Pairing runners with an organization

- Status: Accepted
- Date: 2026-12-16
- Amended: 2026-12-20, only admins approve and revoke, and trusted proxies name the client (ADR 0041)
- Amended: 2026-12-21, a pairing request names the runner's engines (ADR 0043)

## Context

Runners are processes on people's own machines that will hold leases on pipeline stages (ADR 0008) and run agents. Each needs a credential of its own, scoped to one organization, that a person can revoke. Typing a secret into an environment file is what we want to avoid: it ends up in shell history, dotfiles and screenshots, and nobody approved the runner that uses it.

The usual answer is a device flow: the runner asks to pair, shows a short code, and a signed-in person approves it. Its known weakness is phishing. Anyone can start a request, so an attacker can start one and talk a person into approving it ("approve the request named _build-server_"). If the page that lists requests also shows their codes, approving a stranger's runner takes one click.

## Decision

**A runner pairs in three steps, all under its organization's path** (ADR 0020).

1. **The runner asks.** `POST /v1/orgs/{org_id}/runner-pairings` with a `name`, and no credential at all. The answer holds the request's ID, a `code`, a `poll_secret`, when it expires and how often to poll. The runner prints the code in its log and keeps the poll secret to itself.
2. **A person approves.** On the Agents page, the person opens the request and **types the code from the runner's log**. `POST /v1/orgs/{org_id}/runner-pairings/{pairing_id}/approve` sends it. This is a human gate (architecture rule 10): it accepts only a signed-in person's session, never a runner's or an agent's credential, and like every other write it takes an idempotency key (ADR 0014). Any member of the organization may approve, for now.
3. **The runner claims its credential.** It polls `POST /v1/orgs/{org_id}/runner-pairings/{pairing_id}/claim`, with the poll secret as its bearer token. Until approval the answer is `202`; after it, `200` with the runner's ID and its credential, once.

**Secrets are stored only as SHA-256 hashes.** The code, the poll secret and the runner's credential are all random, and Postgres holds only their hashes, so reading the tables pairs nobody and signs nobody in.

- The **code** is 8 characters from an alphabet without look-alikes (no `0`, `O`, `1`, `I`, `L`, `U`), shown as `KDPW-7QXM`. Case, spaces and hyphens do not matter when typing it. The server hashes what was typed and compares the hashes in constant time.
- The **poll secret** is 32 random bytes. A wrong one gets the same `404` as an unknown request.
- The **credential** is `crewboard_runner_` followed by 32 random bytes in base64url; the prefix lets secret scanners recognize a leaked one. It is created when the runner claims it, never before, so its plain text exists only in that one response.

**Claiming is one conditional update.** A single statement marks an approved, unexpired, unclaimed request as claimed and returns it, and the runner and its credential are created in the same transaction. Two concurrent claims cannot both succeed; the second gets `409 PairingAlreadyClaimed`. A runner whose claim response was lost pairs again.

**Runners and their credentials belong to one organization.** The `runners` table has `org_id` and row-level security. Runner endpoints name the organization in their path, and the runner's credential is looked up only inside it. A credential does not expire; revoking the runner is the control, and takes effect on its next request. Revoked runners stay in the table, for audit.

**Runner authentication is separate from session authentication.** Runner endpoints read only `Authorization: Bearer` and never the session cookie; session routes never read `Authorization`. A credential that is unknown, revoked or of another organization gets the same `401 RunnerUnauthenticated`. Runner endpoints record when a runner was last seen, at most every 30 seconds, and the Agents page shows a runner as offline when it has not been seen for 2 minutes. Lease storage adds what a runner is working on.

**The two runner calls are pre-auth writes,** amending ADR 0020's fixed list of four. They have an allowlist of their own: unlike sign-in, they do not require an `Origin`, because a runner is not a browser. Both are safe to retry without an idempotency key: repeating a request only makes another pending one, which expires, and a repeated claim is refused.

**Pairing and revoking are recorded** as `runner.paired` (when the runner claims its credential, with who approved it) and `runner.revoked` (with who revoked it). Their payloads hold IDs only; the runner's name may be a hostname, so it stays out of the event log. A pairing request appends no event, since anyone can make one.

## Phishing and abuse, and what limits them

- **The typed code.** The Agents page and the API never show a pending request's code. Approving needs the code from the runner's own log, so a person can only approve a runner whose output they can see. The page shows each request's name and time left, with a reminder to approve only a runner they started themselves.
- **Few guesses.** After 5 wrong codes, a request can no longer be approved.
- **Expiry.** A request expires 10 minutes after it was made, approved or not. An expired request cannot be approved or claimed.
- **Rate limits.** One client can make at most 10 pairing requests in 10 minutes, counted by IP address; more get `429 TooManyPairingRequests`. An organization holds at most 20 unexpired pending requests; more get the same answer. So one client cannot keep an organization's slots full and block real pairing.
- **The name is untrusted.** It is 1 to 64 characters, with no control characters and no characters that reorder text, and the page renders it only as text.

## Consequences

- Pairing needs no secret in any file, and a person decides which runners join their organization.
- The per-client limit is counted in the server's memory, so each server process has its own count, and a restart resets it. It keys on the address the server sees: behind a reverse proxy, every client looks like the proxy until the server is configured to trust it, so they share one limit. That fails safe (pairing is slower, never unlimited), and a shared limit store can replace it when crewboard runs more than one server.
- A runner that loses its credential pairs again; there is no way to show a credential twice.
- Any member can approve or revoke a runner until roles are enforced.
- Credentials do not rotate; rotation is a follow-up.
- Expired and claimed requests stay in the table until a cleanup job removes them, except that each new request clears up to 100 of its organization's expired ones.

## Alternatives considered

- **A token pasted into an environment file.** What this record avoids: the secret lives in files, and nobody approves the runner.
- **Showing the code on the page and asking the person to compare it.** Simpler, but a person approving a stranger's request is one click away.
- **Approving by typing the code alone, without picking a request.** The code would then have to be unique among the organization's pending requests, and a guessed code would approve someone else's runner.
- **The OAuth device authorization grant (RFC 8628) through an OAuth library.** The same steps with more machinery: client registration and token endpoints that crewboard does not otherwise need.
