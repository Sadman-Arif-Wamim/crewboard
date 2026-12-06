# 18. Idempotency keys: scope, locking and cleanup

- Status: Accepted
- Date: 2026-12-05
- Amends: [ADR 0014](0014-idempotency-keys-with-stored-responses.md)

## Context

ADR 0014 stores each idempotency key per organization, in the same transaction as the write, and answers `409` to a repeat that arrives while the first request is still running. Building it raised four questions the record leaves open:

- Keys are chosen by clients. Two agents in one organization can choose the same key, and neither may ever receive the other's stored response.
- A row inserted in the write's own transaction is invisible to other transactions until it commits. A concurrent repeat would wait on the row's lock and then replay, rather than get `409`.
- A replayed `201 Created` should carry the same `Location` as the original, but storing arbitrary response headers could repeat data that only the first response should carry.
- Row-level security shows `crewboard_app` only the current organization's rows, so the application cannot delete expired keys across organizations.

## Decision

- **Scope.** A key belongs to an organization and a principal: the signed-in user, or the agent's run. Records live in `idempotency_records`, keyed by `(org_id, principal_kind, principal_id, key)`. Both values come from one request-context dependency that sign-in provides. The table replaces `idempotency_keys`, whose primary key could not hold the principal without a contract migration. A later contract migration drops `idempotency_keys`.
- **Locking.** A write first takes a transaction-scoped advisory lock (`pg_try_advisory_xact_lock`) on a hash of its organization, principal and key. If the lock is taken, the request gets `409` at once. Holding the lock, it looks for a live record: the same fingerprint replays it, and a different one gets `422`. Otherwise the write runs, and its record is inserted in the same transaction. A record that exists therefore always holds a response. A write that fails rolls back its record too, so the client can retry. A hash collision can only cause a spurious `409`, never a wrong replay.
- **Fingerprint.** SHA-256 over the method, the path with its query, and the body in RFC 8785 canonical form, taken before schema validation, so fields a schema would strip still count.
- **Headers.** Only allowlisted response headers are stored and replayed, starting with `Location`. Write handlers can only set allowlisted headers, the store drops any other, and a check constraint on the table refuses them. Adding a header changes the allowlist and that constraint together.
- **Cleanup.** `public.crewboard_delete_expired_idempotency_records(expired_before, max_rows)` deletes one batch of expired records across organizations. It is `SECURITY DEFINER`, owned by the migration role, with its `search_path` pinned to `pg_catalog, pg_temp` and every name schema-qualified. It raises an error if its owner is subject to row-level security, rather than deleting nothing. `EXECUTE` is revoked from `PUBLIC` and granted only to `crewboard_app`.
- **Where cleanup runs, for now.** Each server instance runs the cleanup once at startup and then hourly, in batches of 1,000, and stops it during shutdown before closing its pool. Running it on several instances is harmless. A failed run is logged as `idempotency cleanup failed`; operators alert on that message repeating.

## Consequences

- Retries are safe per caller, and callers cannot read each other's responses through a shared key.
- A concurrent repeat is refused immediately instead of holding a connection while it waits.
- Advisory locks share one keyspace per database. Any other use of them must not collide with these hashes.
- `idempotency_keys` stays in the schema, unused, until its contract migration ships.
- The cleanup function is the one place that bypasses row-level security. Changes to it need the same care as a change to the policies.

## Alternatives considered

- **Insert the key in its own committed transaction first.** Makes a running request visible, so a repeat gets `409`. But the key and the write would no longer commit together, which ADR 0014 requires, and a crash between them leaves a key with no response.
- **Wait on the row lock, then replay.** Simpler, but a slow write would hold every retry's connection, and clients would never see the `409` that ADR 0014 promises.
- **Add a principal column to `idempotency_keys`.** Needs its primary key dropped and recreated, which is a contract change, while the table offers nothing worth keeping.
- **A row-level security policy that lets `crewboard_app` delete expired rows.** A delete with a `WHERE` clause also needs a `SELECT` policy, which would let the application read other organizations' expired records.
- **Run the cleanup as a Temporal schedule in the worker.** Runs it once rather than per instance, but the worker has no database access yet. It is the planned follow-up.
