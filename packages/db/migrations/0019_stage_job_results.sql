-- What a runner reports when it finishes a job (P1-26): the commit it pushed, its diff
-- statistics and test result, or why it failed. Stored as JSON the application parses, with its
-- outcome matching the job's own.
--
-- Expand-only: a nullable column. Jobs completed before it stay without a result.

ALTER TABLE stage_jobs
  ADD COLUMN result jsonb CHECK (
    result IS NULL
    OR (
      status = 'completed'
      AND result ->> 'outcome' = outcome
      AND octet_length(result::text) <= 65536
    )
  );

GRANT UPDATE (result) ON stage_jobs TO crewboard_app;
