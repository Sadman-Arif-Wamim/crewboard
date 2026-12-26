-- What a runner says of itself for dependency setup (ADR 0054): whether it can download dependencies,
-- and what keeps it from working.
--
-- Expand-only: two nullable columns that the previous release neither reads nor writes. A run's setup
-- is stored in stage_jobs.result, whose shape the application checks. The previous release cannot
-- read such a result, so update the server and the worker together, and every runner after them.

ALTER TABLE runners
  -- Null until a runner of this release claims.
  ADD COLUMN downloads_dependencies boolean,
  ADD COLUMN problem text
    CONSTRAINT runners_problem_known CHECK (problem IN ('sandbox_outdated'));
GRANT UPDATE (downloads_dependencies, problem) ON runners TO crewboard_app;
