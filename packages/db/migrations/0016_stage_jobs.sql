-- Stage jobs and their leases (ADR 0008, ADR 0027). A stage job is one attempt at one stage of a
-- ticket's pipeline run; runners claim it through a lease that carries a fencing token. The lease
-- lives on the job's own row, so granting, checking and writing are one row's conditional update.
--
-- Every time below comes from the application's clock as a parameter, never from now(), so
-- Postgres and the domain always judge lease expiry alike.

CREATE TABLE stage_jobs (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  -- The pipeline run the job belongs to. Runs get a table of their own with the workflow (P1-32).
  run_id uuid NOT NULL,
  -- The stage's name in the pipeline file; the same rule as packages/pipeline-spec.
  stage text NOT NULL CHECK (stage ~ '^[a-z][a-z0-9-]{0,31}$'),
  -- 1 for a stage's first attempt. A retry is a new job with the next number.
  attempt integer NOT NULL CHECK (attempt >= 1),
  queued_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'leased', 'completed')),
  -- The last token granted. No default: a job starts from the token its creator gives it, above
  -- the previous attempt's, so a runner still holding that attempt's lease is fenced off here too.
  fencing_token integer NOT NULL CHECK (fencing_token >= 0),
  lease_id uuid,
  holder_runner_id uuid,
  lease_expires_at timestamptz,
  outcome text CHECK (outcome IN ('succeeded', 'failed')),
  completed_by uuid,
  completed_at timestamptz,
  -- A leased job has a whole lease, and only a leased job has one.
  CHECK (
    (status = 'leased')
    = (lease_id IS NOT NULL AND holder_runner_id IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  CHECK (
    (lease_id IS NULL) = (holder_runner_id IS NULL)
    AND (lease_id IS NULL) = (lease_expires_at IS NULL)
  ),
  CHECK (status <> 'leased' OR fencing_token >= 1),
  -- A completed job has its outcome, who completed it and when, and only a completed job has them.
  CHECK (
    (status = 'completed')
    = (outcome IS NOT NULL AND completed_by IS NOT NULL AND completed_at IS NOT NULL)
  ),
  CHECK (
    (outcome IS NULL) = (completed_by IS NULL) AND (outcome IS NULL) = (completed_at IS NULL)
  ),
  FOREIGN KEY (org_id, project_id, ticket_id) REFERENCES tickets (org_id, project_id, id),
  FOREIGN KEY (org_id, holder_runner_id) REFERENCES runners (org_id, id),
  FOREIGN KEY (org_id, completed_by) REFERENCES runners (org_id, id),
  UNIQUE (org_id, run_id, stage, attempt)
);

-- Claiming: an organization's unfinished jobs, oldest first.
CREATE INDEX stage_jobs_claimable_idx ON stage_jobs (org_id, queued_at, id)
  WHERE status <> 'completed';
-- The Agents page: which job each runner holds.
CREATE INDEX stage_jobs_holder_idx ON stage_jobs (org_id, holder_runner_id)
  WHERE status = 'leased';

ALTER TABLE stage_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY stage_jobs_isolation ON stage_jobs
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: the application reads jobs and changes their state and lease. Creating jobs
-- arrives with the pipeline workflow, which grants INSERT then.
GRANT SELECT ON stage_jobs TO crewboard_app;
GRANT UPDATE (
  status, fencing_token, lease_id, holder_runner_id, lease_expires_at,
  outcome, completed_by, completed_at
) ON stage_jobs TO crewboard_app;
