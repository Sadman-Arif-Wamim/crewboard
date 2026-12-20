# 0042. Backups, online indexes, progress retention and weekly dependency updates

- Status: Accepted
- Date: 2026-12-20
- Amends: [ADR 0038](0038-members-read-run-progress.md), [ADR 0018](0018-idempotency-scope-locking-and-cleanup.md)

## Context

Four operational gaps were open. Nothing said how to back crewboard up, or proved that a backup restores. Every migration ran in a transaction, where `CREATE INDEX CONCURRENTLY` cannot run, so an index on a large table blocked writes while it built. Progress entries (ADR 0038) are the one table that grows with every run and is never read again once a job is old. Dependabot ran monthly and opened an unbounded number of pull requests.

## Decision

**A backup is a folder** made by `deploy/compose/backup.sh`: `database.dump`, a custom-format `pg_dump` of the crewboard database, taken first, then `repositories/<org_id>/<project_id>.bundle`, a `git bundle --all` of each project's repository. The repositories are bundled after the database, so every commit the database names exists in the backup; one made since only adds. `restore.sh` restores both into a fresh stack: the database in one transaction, refusing a database that has tables, and each repository beside its place and then moved in whole, refusing one that exists. No cloud storage and no new dependency: it runs `pg_dump`, `pg_restore` and `git` in the images of the Compose stack. Temporal's databases and the capability key are not in it (see the document in `docs/`).

**A drill proves it in CI.** An integration test starts two Compose stacks with only Postgres, seeds the first with two organizations, events written through the event store and real repositories, backs it up and restores it into the second with the two scripts, then checks that each organization's hash chain verifies, every table has the same number of rows, each organization's latest event and head have the same hash, the migrations are the same, every merge commit the restored database records exists in the restored repositories, and every branch is at the same commit.

**A migration named `NNNN_words.no-transaction.sql` runs outside a transaction.** It must hold exactly one statement, `CREATE [UNIQUE] INDEX CONCURRENTLY <name> ON …`, without `IF NOT EXISTS`; the planner reads statements as Postgres does, so a semicolon in a string, comment or dollar-quoted body does not count. `CONCURRENTLY` in any other file is rejected. The runner sends it without the 5-second lock timeout, since the build waits for older transactions without blocking new ones. A failed build leaves an invalid index, which the next run drops and builds again; a valid index of that name with no record is never dropped, and the run fails and says so. The runner now polls for its advisory lock instead of waiting on it, because a session waiting on the lock holds a transaction that a concurrent build in the other runner would wait for.

**Migration 0027 stays as it is.** It created the `plan.approved` index in a transaction. Replacing its file changes its checksum, and every database that applied it would then refuse to migrate. A new migration that dropped and rebuilt the index would only repeat the lock it avoids. Future indexes on large tables use the new mechanism; migration 0029 is the first.

**Progress is deleted after `CREWBOARD_PROGRESS_RETENTION_DAYS` (default 180, at least 2)** after the job ended. Each worker instance runs a loop, once at startup and then hourly, that calls `crewboard_delete_old_run_progress`, in batches of 1,000 entries, up to 100 batches a run, each batch its own short transaction. The function picks the oldest 100 ended jobs that still have progress, in index order, deletes up to the batch size of their entries, and marks a job `progress_pruned_at` once none is left, so it leaves the partial index and is never read again. Running it on several instances is harmless: picked jobs are locked with `SKIP LOCKED`. Only entries are deleted: the job, its result, its events and its artifacts stay. The run's API returns `progress_pruned_at` for an ended job, and the run page says when the session entries were removed instead of showing an empty session.

**The function is callable by the worker only.** It crosses organizations, so like ADR 0018's cleanup it is `SECURITY DEFINER`, owned by the migration role, with `search_path` pinned to `pg_catalog, pg_temp` and every name schema-qualified, and it refuses to run if its owner is subject to row-level security. `EXECUTE` is revoked from `PUBLIC` and granted to a new role, `crewboard_worker`, which is not a superuser, does not bypass row-level security, and is a member of `crewboard_app`, so it has that role's privileges and no others. The worker connects as it; the server stays `crewboard_app` and cannot call the function, which a test proves. The function also refuses a cutoff within the last day, which no caller can lower.

**Dependabot runs weekly,** with each ecosystem (npm, GitHub Actions, Docker, Docker Compose) grouped into one pull request for minor and patch updates and one for major updates. Nothing is pinned or added by this record.

## Consequences

- A database that exists gets `crewboard_worker` from migration 0028 with no password. Before the worker connects as it, an operator runs `ALTER ROLE crewboard_worker LOGIN PASSWORD '…'` and changes the worker's `CREWBOARD_DATABASE_URL`. A new Compose stack creates the role in `postgres/init/30-crewboard-worker.sql`, which also makes it a member of `crewboard_app`, because a dump does not carry role memberships.
- Until a worker connects as `crewboard_worker`, the retention loop fails with `progress retention failed; retrying at the next run`. Operators alert on that message repeating, as for the idempotency cleanup.
- The worker's image is named `crewboard-worker:local` in the Compose file, so the scripts and a second stack run the image already built.
- A backup holds everything crewboard knows about people and their work. The scripts make it readable only by its owner; where it is kept is the operator's decision.
- A restored stack loses the pipelines that were running (Temporal's state) and the tokens signed with a lost capability key.
- Deleted progress cannot be brought back except from a backup.

## Alternatives considered

- **`pg_dump` only.** Restores a database whose tickets and merges name commits that no longer exist.
- **Back up Temporal too.** Its databases would be taken at a different moment from crewboard's, so a restored workflow could disagree with the restored tickets. Replaying pipelines from the event log is a larger decision than this record.
- **Mark a non-transactional migration with a comment.** A file name is visible in a listing and cannot be missed by the parser, as `.contract.sql` is not.
- **Allow any single statement.** Only an index build gains from leaving the transaction; a failed build has a known repair, which other statements do not.
- **Rewrite 0027.** Breaks every database that applied it.
- **Grant the function to `crewboard_app`, as ADR 0018 did.** Then the server, the process that serves people, could delete anyone's progress.
- **Partition progress by month and drop partitions.** Fast, but a table that is already in use would need a rewrite for a table that deletes quickly enough in batches.
- **A Temporal schedule for the loop.** It would run once rather than per instance, but ADR 0018 chose the same loop and its replacement belongs to both.
