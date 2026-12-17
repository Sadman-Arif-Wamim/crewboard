-- Merges of tickets' approved work into their project's main (ADR 0035), one row per run.
--
-- Expand-only: a new table and an index, which the previous release does not use.

CREATE TABLE ticket_merges (
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  -- The run whose work was approved. A run is merged at most once, so a replayed merge finds this.
  run_id uuid NOT NULL,
  -- The commit the person approved, the only one the merge may take.
  approved_commit text NOT NULL CHECK (approved_commit ~ '^[0-9a-f]{40}$'),
  outcome text NOT NULL CHECK (outcome IN ('merged', 'conflicted')),
  merge_commit text CHECK (merge_commit ~ '^[0-9a-f]{40}$'),
  -- The commit of main the work conflicted with, where the next build starts.
  main_commit text CHECK (main_commit ~ '^[0-9a-f]{40}$'),
  -- What conflicted, for the next build's agent. It names the repository's files: untrusted text.
  conflict_summary text CHECK (length(conflict_summary) BETWEEN 1 AND 16000),
  decided_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, run_id),
  CHECK ((outcome = 'merged') = (merge_commit IS NOT NULL)),
  CHECK ((outcome = 'conflicted') = (main_commit IS NOT NULL AND conflict_summary IS NOT NULL)),
  CHECK ((main_commit IS NULL) = (conflict_summary IS NULL)),
  FOREIGN KEY (org_id, project_id, ticket_id) REFERENCES tickets (org_id, project_id, id)
);

-- Done is final, so a ticket is merged at most once, however many of its runs conflicted before.
CREATE UNIQUE INDEX ticket_merges_merged_once ON ticket_merges (org_id, ticket_id)
  WHERE outcome = 'merged';

ALTER TABLE ticket_merges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_merges FORCE ROW LEVEL SECURITY;
CREATE POLICY ticket_merges_isolation ON ticket_merges
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: a decided merge never changes.
GRANT SELECT, INSERT ON ticket_merges TO crewboard_app;

-- A ticket's latest change, read before each merge to refuse a superseded run.
CREATE INDEX stage_jobs_ticket_idx ON stage_jobs (org_id, ticket_id, queued_at, id);
