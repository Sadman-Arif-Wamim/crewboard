-- What a runner forwards of its agent's session while it works on a job (P1-25): coalesced
-- entries, in order, each with the fencing token of the lease that wrote it. Progress is not
-- part of the hash-chained event log; a job holds at most 2,000 entries and 2 MiB of them, which
-- the application checks under the job's lock before it appends.
--
-- Expand-only: a new table, and a unique constraint on stage_jobs for its foreign key.

ALTER TABLE stage_jobs ADD CONSTRAINT stage_jobs_org_id_id_key UNIQUE (org_id, id);

CREATE TABLE stage_job_progress (
  org_id uuid NOT NULL,
  job_id uuid NOT NULL,
  -- 1 for the job's first entry. The application numbers them while it holds the job's lock.
  seq integer NOT NULL CHECK (seq >= 1),
  fencing_token integer NOT NULL CHECK (fencing_token >= 1),
  kind text NOT NULL CHECK (kind IN ('message', 'thought', 'tool_call', 'plan')),
  body jsonb NOT NULL CHECK (body ->> 'kind' = kind),
  -- The entry's JSON in UTF-8 bytes, as the domain counts it against the job's limit.
  bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 65536),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, job_id, seq),
  FOREIGN KEY (org_id, job_id) REFERENCES stage_jobs (org_id, id)
);

ALTER TABLE stage_job_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_job_progress FORCE ROW LEVEL SECURITY;
CREATE POLICY stage_job_progress_isolation ON stage_job_progress
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: progress is only ever read and appended.
GRANT SELECT, INSERT ON stage_job_progress TO crewboard_app;
