-- What an agent hands in through the board's tools (P1-30): small text documents, and its request
-- for a review, each with the fencing token of the lease that wrote it. The agent's own words live
-- here only; the events beside them hold IDs.
--
-- Expand-only: two new tables.

CREATE TABLE stage_job_artifacts (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  job_id uuid NOT NULL,
  fencing_token integer NOT NULL CHECK (fencing_token >= 1),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  -- The application's configured limit is at most this, and usually far less.
  body text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 1048576),
  attached_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, job_id) REFERENCES stage_jobs (org_id, id)
);

-- A job's artifacts are counted before each new one, and listed together.
CREATE INDEX stage_job_artifacts_job_idx ON stage_job_artifacts (org_id, job_id, id);

CREATE TABLE stage_job_review_requests (
  org_id uuid NOT NULL,
  job_id uuid NOT NULL,
  fencing_token integer NOT NULL CHECK (fencing_token >= 1),
  summary text NOT NULL CHECK (octet_length(summary) BETWEEN 1 AND 8192),
  requested_at timestamptz NOT NULL,
  -- One request per lease: whoever takes the job over asks for itself.
  PRIMARY KEY (org_id, job_id, fencing_token),
  FOREIGN KEY (org_id, job_id) REFERENCES stage_jobs (org_id, id)
);

ALTER TABLE stage_job_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_job_artifacts FORCE ROW LEVEL SECURITY;
CREATE POLICY stage_job_artifacts_isolation ON stage_job_artifacts
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

ALTER TABLE stage_job_review_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_job_review_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY stage_job_review_requests_isolation ON stage_job_review_requests
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: both are only ever read and appended.
GRANT SELECT, INSERT ON stage_job_artifacts, stage_job_review_requests TO crewboard_app;
