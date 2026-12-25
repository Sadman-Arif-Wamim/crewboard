-- What a run may use, and when the server takes a job back (ADRs 0049 and 0050).
--
-- Expand-only: nullable columns, and a check on `result` that allows more than before. The previous
-- release writes none of the columns: a profile it edits keeps its limits, and a job it lets a
-- runner claim has no limits recorded and is never taken back early.

-- Each role's limits, as the agent_profile.updated event writes them; null for the defaults.
ALTER TABLE agent_profiles
  ADD COLUMN limits jsonb CHECK (limits IS NULL OR jsonb_typeof(limits) = 'object');
GRANT INSERT (limits), UPDATE (limits) ON agent_profiles TO crewboard_app;

ALTER TABLE stage_jobs
  -- The limits the job's last claim gave its run.
  ADD COLUMN limits jsonb CHECK (limits IS NULL OR jsonb_typeof(limits) = 'object'),
  -- No renewal moves the lease of the job's last claim past this time.
  ADD COLUMN take_back_at timestamptz;
GRANT UPDATE (limits, take_back_at) ON stage_jobs TO crewboard_app;

-- A result may now hold the output of two test runs, each of up to 16 Ki characters. The new check
-- allows everything the old one did, so no stored row can break it. Postgres chose the old one's
-- name, so it is found by what it checks: STRICT stops the migration unless there is exactly one.
DO $$
DECLARE
  old_check text;
BEGIN
  SELECT conname INTO STRICT old_check
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'stage_jobs'::regclass AND contype = 'c'
    AND pg_catalog.pg_get_constraintdef(oid) LIKE '%octet_length(%result%';
  EXECUTE pg_catalog.format('ALTER TABLE stage_jobs DROP CONSTRAINT %I', old_check);
END
$$;
ALTER TABLE stage_jobs
  ADD CONSTRAINT stage_jobs_result_whole CHECK (
    result IS NULL
    OR (
      status = 'completed'
      AND result ->> 'outcome' = outcome
      AND octet_length(result::text) <= 262144
    )
  ) NOT VALID;
ALTER TABLE stage_jobs VALIDATE CONSTRAINT stage_jobs_result_whole;
