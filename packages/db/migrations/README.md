# Migrations

Plain SQL files, applied in order by `pnpm --filter @crewboard/db migrate`. The runner connects with `CREWBOARD_MIGRATION_DATABASE_URL`, as the role that owns the schema, never as `crewboard_app`. Each file runs in its own transaction and is recorded in `schema_migrations` with a SHA-256 checksum. An advisory lock stops two runners from migrating at once.

## Rules

- **Name** each file `NNNN_words_with_underscores.sql`, numbered from `0001` with no gaps.
- **Never edit a migration once it has been merged.** The runner refuses to run if an applied file has changed or gone missing. Fix a mistake with a new migration.
- **Expand, then contract.** Every migration must be safe to run while the previous release is still serving traffic:
  - An **expand** migration only adds: new tables, nullable columns or columns with defaults, indexes, policies and grants. The runner rejects an expand migration that drops, renames or truncates anything, changes a column's type or makes a column `NOT NULL`.
  - A **contract** migration removes or reshapes what no running code uses any more. Its name ends in `.contract.sql`, for example `0007_drop_tickets_legacy_title.contract.sql`. It ships at least one release after the code that stopped using what it removes.
  - Renaming a column, for example, takes three releases: add the new column and write to both; backfill and switch reads; then drop the old column in a contract migration.
- **Keep locks short.** Statements wait at most 5 seconds for a lock held by live traffic, then the migration fails rather than queueing requests behind it. Create an index on a large table with `CREATE INDEX CONCURRENTLY`, in a file named `NNNN_words.no-transaction.sql` that holds that one statement and nothing else. The runner sends such a file outside a transaction and without the lock timeout, because the build only waits for older transactions and blocks no one. It rejects a marked file with a second statement, with `IF NOT EXISTS`, or with anything other than `CREATE [UNIQUE] INDEX CONCURRENTLY`, and rejects `CONCURRENTLY` in any other file. A build that fails leaves an invalid index; the next run drops it and builds again. An index that is valid but has no record is left alone and the run fails: drop it by hand if an earlier run built it. A migration that was already applied is never converted, because its checksum would change.
- **Tenancy.** Every organization-scoped table has an `org_id` column, `ENABLE` and `FORCE ROW LEVEL SECURITY`, and a policy on `crewboard_current_org_id()`. Grant `crewboard_app` only the privileges the application needs. The integration tests fail if a table with `org_id` lacks row-level security.
- **Events are append-only.** Never grant `UPDATE`, `DELETE` or `TRUNCATE` on `events` to `crewboard_app`.
