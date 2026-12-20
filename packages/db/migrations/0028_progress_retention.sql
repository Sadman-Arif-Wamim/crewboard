-- Run progress retention (ADR 0042): the worker deletes the progress entries of jobs that ended
-- long ago, in small batches, and notes on each job that it did.
--
-- Expand-only: a nullable column, a role and a function. The previous release never reads or
-- writes the column.

-- When a job's progress entries were deleted. Null until then, and for a job that is still
-- running, so a person reading an old run can be told why its session is gone.
ALTER TABLE stage_jobs ADD COLUMN progress_pruned_at timestamptz;
-- Added without scanning the table, then checked: only an ended job has its progress deleted.
ALTER TABLE stage_jobs ADD CONSTRAINT stage_jobs_progress_pruned_ended
  CHECK (progress_pruned_at IS NULL OR status IN ('completed', 'abandoned')) NOT VALID;
ALTER TABLE stage_jobs VALIDATE CONSTRAINT stage_jobs_progress_pruned_ended;

-- The role the worker connects as. It has everything crewboard_app has, through membership, and
-- the retention function besides, which crewboard_app does not. The server stays crewboard_app,
-- so it cannot delete anyone's progress. NOLOGIN here: a password is a deployment's choice, set
-- with `ALTER ROLE crewboard_worker LOGIN PASSWORD ...` (the Compose stack's init script does).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'crewboard_worker') THEN
    CREATE ROLE crewboard_worker NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
GRANT crewboard_app TO crewboard_worker WITH INHERIT TRUE;

-- One batch: picks up to 100 of the oldest jobs that ended before `finished_before` and still
-- have progress to delete, deletes up to `max_rows` of their entries, and marks each of those
-- jobs `cleared_at` once none is left. Returns what it did; a batch that did nothing means
-- nothing is left. It crosses organizations, so row-level security would hide the rows from
-- crewboard_app; it runs as its owner for this one purpose, as ADR 0018's cleanup does.
CREATE FUNCTION public.crewboard_delete_old_run_progress(
  finished_before timestamptz,
  cleared_at timestamptz,
  max_rows integer
) RETURNS TABLE (rows_deleted integer, jobs_cleared integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  picked_orgs uuid[];
  picked_jobs uuid[];
  deleted integer;
  cleared integer;
BEGIN
  -- FORCE ROW LEVEL SECURITY applies to an owner that is neither a superuser nor BYPASSRLS, and
  -- would make this delete nothing without saying so.
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'public.crewboard_delete_old_run_progress must be owned by a role that bypasses row-level security';
  END IF;
  IF finished_before IS NULL OR cleared_at IS NULL OR max_rows IS NULL
     OR max_rows < 1 OR max_rows > 10000 THEN
    RAISE EXCEPTION 'expected a cutoff, a time and a batch size from 1 to 10000';
  END IF;
  -- A floor the caller cannot lower: a recent run is still being read.
  IF finished_before > pg_catalog.now() - interval '1 day' THEN
    RAISE EXCEPTION 'progress of a job that ended within the last day is never deleted';
  END IF;

  SELECT
    coalesce(pg_catalog.array_agg(picked.org_id), '{}'),
    coalesce(pg_catalog.array_agg(picked.id), '{}')
  INTO picked_orgs, picked_jobs
  FROM (
    SELECT job.org_id, job.id
    FROM public.stage_jobs AS job
    WHERE job.progress_pruned_at IS NULL
      AND job.status IN ('completed', 'abandoned')
      AND coalesce(job.completed_at, job.abandoned_at) < finished_before
    ORDER BY coalesce(job.completed_at, job.abandoned_at), job.org_id, job.id
    LIMIT 100
    -- A job another batch is clearing right now is left to it.
    FOR UPDATE SKIP LOCKED
  ) AS picked;

  DELETE FROM public.stage_job_progress AS progress
  USING (
    SELECT entry.org_id, entry.job_id, entry.seq
    FROM public.stage_job_progress AS entry
    WHERE (entry.org_id, entry.job_id) IN (
      SELECT unnest.org_id, unnest.id FROM ROWS FROM (pg_catalog.unnest(picked_orgs), pg_catalog.unnest(picked_jobs)) AS unnest(org_id, id)
    )
    LIMIT max_rows
  ) AS doomed
  WHERE progress.org_id = doomed.org_id
    AND progress.job_id = doomed.job_id
    AND progress.seq = doomed.seq;
  GET DIAGNOSTICS deleted = ROW_COUNT;

  UPDATE public.stage_jobs AS job
  SET progress_pruned_at = cleared_at
  FROM ROWS FROM (pg_catalog.unnest(picked_orgs), pg_catalog.unnest(picked_jobs)) AS picked(org_id, id)
  WHERE job.org_id = picked.org_id
    AND job.id = picked.id
    AND NOT EXISTS (
      SELECT FROM public.stage_job_progress AS entry
      WHERE entry.org_id = job.org_id AND entry.job_id = job.id
    );
  GET DIAGNOSTICS cleared = ROW_COUNT;

  RETURN QUERY SELECT deleted, cleared;
END
$$;

-- Functions are executable by PUBLIC by default; only the worker's role may run this one.
REVOKE EXECUTE ON FUNCTION public.crewboard_delete_old_run_progress(timestamptz, timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crewboard_delete_old_run_progress(timestamptz, timestamptz, integer) TO crewboard_worker;
