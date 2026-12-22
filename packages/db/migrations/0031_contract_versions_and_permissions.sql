-- Role contracts and permission decisions (ADR 0044). A job records the version of its role's
-- contract that its last claim gave it, and a job's progress may hold what the runner answered when
-- the agent asked for something. How many requests it allowed and refused is in the job's result.
--
-- Expand-only: a nullable column, and a check that accepts one more kind. The previous release
-- never writes the kind; a job it claims has no version and counts as having the first.

ALTER TABLE stage_jobs
  -- Null before a claim, and for claims before versions were recorded. A job given back to the
  -- queue keeps it until the next claim.
  ADD COLUMN contract_version integer;
-- Added without scanning the tables, then checked.
ALTER TABLE stage_jobs
  ADD CONSTRAINT stage_jobs_contract_version_positive CHECK (contract_version >= 1) NOT VALID;
ALTER TABLE stage_jobs VALIDATE CONSTRAINT stage_jobs_contract_version_positive;
GRANT UPDATE (contract_version) ON stage_jobs TO crewboard_app;

ALTER TABLE stage_job_progress
  ADD CONSTRAINT stage_job_progress_kind_known
    CHECK (kind IN ('message', 'thought', 'tool_call', 'plan', 'permission')) NOT VALID;
ALTER TABLE stage_job_progress VALIDATE CONSTRAINT stage_job_progress_kind_known;
ALTER TABLE stage_job_progress DROP CONSTRAINT stage_job_progress_kind_check;
