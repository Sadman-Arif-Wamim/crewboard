-- What members read about runs (ADR 0038): when a runner claimed each job, the trace that queued
-- it, a planner's run by its brief, a project's briefs, and a wake-up for live progress.
--
-- Expand-only: two nullable columns, two indexes and a trigger. The previous release never writes
-- the columns, so a job it queued or claimed reads as having no trace and no claim time.

-- When the job's current or last lease was granted, by the app's clock. Kept after the lease
-- ends, so a finished job still says how long its last runner worked on it.
ALTER TABLE stage_jobs
  ADD COLUMN leased_at timestamptz,
  -- The trace of the decision that queued the job, so a person can open the run's trace.
  ADD COLUMN trace_id text CHECK (trace_id ~ '^[0-9a-f]{32}$');

GRANT INSERT (trace_id) ON stage_jobs TO crewboard_app;
GRANT UPDATE (leased_at) ON stage_jobs TO crewboard_app;

-- A brief's planner run: its latest job. Planner jobs are few, so the index holds only theirs.
CREATE INDEX stage_jobs_brief_idx ON stage_jobs (org_id, brief_id, queued_at, id)
  WHERE brief_id IS NOT NULL;

-- A project's briefs, newest first: brief IDs are UUIDv7, so ID order is submission order.
CREATE INDEX briefs_project_idx ON briefs (org_id, project_id, id);

-- Wakes the server's progress streams when a runner reports progress (ADR 0038), as migration
-- 0006 does for the outbox. Postgres sends it only on commit and folds the notifications of one
-- transaction into one. The payload is the organization's ID and nothing else: a hint, never data.

-- Runs as the inserting role; crewboard_app may notify without further grants.
CREATE FUNCTION public.crewboard_notify_progress() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_catalog.pg_notify('crewboard_progress', NEW.org_id::text);
  RETURN NULL;
END
$$;

-- Only the trigger calls it; firing a trigger does not check this privilege.
REVOKE EXECUTE ON FUNCTION public.crewboard_notify_progress() FROM PUBLIC;

CREATE TRIGGER stage_job_progress_notify
  AFTER INSERT ON public.stage_job_progress
  FOR EACH ROW
  EXECUTE FUNCTION public.crewboard_notify_progress();
