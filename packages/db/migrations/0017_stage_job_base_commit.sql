-- The commit each stage job starts from (ADR 0028): a commit on the project's main, set when the
-- job is created, which the runner checks out on the run's branch.
--
-- Expand-only: the column is nullable, and NOT VALID makes Postgres require a value on every row
-- written from now on without checking rows already there. No install has any yet, since the
-- application cannot create jobs until the pipeline workflow does; a later contract migration
-- validates the constraint once that holds everywhere.

ALTER TABLE stage_jobs
  ADD COLUMN base_commit text CHECK (base_commit ~ '^[0-9a-f]{40}$');

ALTER TABLE stage_jobs
  ADD CONSTRAINT stage_jobs_base_commit_required CHECK (base_commit IS NOT NULL) NOT VALID;
