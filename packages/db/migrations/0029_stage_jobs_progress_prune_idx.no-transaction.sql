-- The retention batch's query (0028): the oldest ended jobs that still have progress to delete.
-- Partial, so a job leaves the index once its progress is deleted, and it covers the WHERE and
-- ORDER BY of that query in order. The first migration to use CONCURRENTLY (ADR 0042): stage_jobs
-- is the largest table that runs write to.
CREATE INDEX CONCURRENTLY stage_jobs_progress_prune_idx
  ON stage_jobs ((coalesce(completed_at, abandoned_at)), org_id, id)
  WHERE progress_pruned_at IS NULL AND status IN ('completed', 'abandoned');
