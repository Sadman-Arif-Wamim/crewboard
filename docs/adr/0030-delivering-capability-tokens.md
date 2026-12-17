# 30. Delivering runs' capability tokens without storing them

- Status: Accepted
- Date: 2026-12-17
- Amended by: [ADR 0031](0031-mcp-server-for-agents.md)

## Context

ADR 0011 gives each run a signed capability token. Its runner learns of the run by claiming a stage job (ADR 0027), so the claim's response looks like the place for the token. But the claim is an idempotent write: its response is stored for 24 hours and replayed to a retry (ADR 0014). A token in it would sit in Postgres and its backups, usable by anyone who reads the table. A run's token must never be stored: not in the database, not in logs, and not in a stored response.

The server also needs a private key to sign with. No key may be committed, not even a fake one, yet the Compose stack must still start from a fresh clone with no configuration.

## Decision

**The runner fetches the token with a read of its own.** `GET /v1/orgs/{org_id}/stage-jobs/{job_id}/capability-token` takes the runner's credential and the lease's fencing token in `Crewboard-Fencing-Token`, and is fenced like every route under a job's path (ADR 0028). It answers `{ token, expires_at }` with `Cache-Control: no-store`.

- Reads have no idempotency record, so nothing stores the answer. The claim's response does not change.
- The token is minted while answering, from the lease as it is then. Nothing is written and no event is recorded: `stage_job.claimed` already records the grant.
- Asking again mints another token for the same lease, with the same authority. A runner whose claim answer was lost replays the claim, then asks for its token as usual.
- Logs hold a request's method and path only, and spans hold no bodies or headers. Tests search the stored responses, the logs and every table with an organization for the token.

**A token lasts at most `CREWBOARD_CAPABILITY_LIFETIME_MS`,** 1 hour unless set, from 1 minute to 1 day. The default is the default pipeline's timeout for an agent stage. The lease is the tighter bound: the policy checks every call against the job's lease as it is now, so a token stops working once its job is claimed again, released or completed, or its lease runs out. A runner whose stage may run longer asks for a new token before the old one expires.

**Every agent tool is allowed for now.** The pipeline file says nothing about tools, so each run gets the six of ADR 0005.

**The signing key comes from the environment.** `CREWBOARD_CAPABILITY_PRIVATE_KEY` is an Ed25519 private key, PKCS #8 DER in base64. The server refuses to start without a valid one, and its message never repeats the value. `apps/server/src/capability-key-cli.ts` makes a key; tests make theirs when they run.

**The Compose stack makes its own key.** A one-shot job, `capability-key`, writes one on first start to a volume that only the server's user can read, and keeps it afterwards. The server mounts the volume read-only, and its start command reads the key into the variable unless `.env` sets one.

## Consequences

- Reading the database, a backup or the logs gives nobody a run's token.
- Each job costs the runner one more small request.
- Each tool call reads the job's row. That is what lets a lease's end take effect at once.
- There is one key, without overlap. Changing it makes every token useless at once, and runners must fetch new ones. Rotation without that gap is a follow-up.
- Whoever holds the key can mint tokens for any run, though only for a lease that is current. It needs the same care as the database password.
- `docker compose down --volumes` deletes the key, and the next start makes another.

## Alternatives considered

- **The token in the claim's response, left out of the stored copy.** One request fewer, but a replay would no longer repeat the original response, which ADR 0014 promises, and one mistake in that exception would store tokens.
- **Encrypting the stored response.** Keeps the claim whole, but the token is still stored, and there is another key to manage.
- **A write that mints the token.** It changes nothing on the server, and as a write its response would be stored like the claim's.
- **A fake key in the Compose file, like its passwords.** Simple, but every install that kept it would accept tokens anyone can sign.
- **A variable naming the key's file.** A second way to configure one value in the server, where the stack's start command needs a few lines.
