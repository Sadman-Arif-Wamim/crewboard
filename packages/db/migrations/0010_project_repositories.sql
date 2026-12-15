-- One row per project whose repository exists with its first commit on main (P1-09). Written once,
-- in the transaction that appends its repository.ready event, and never changed.
CREATE TABLE project_repositories (
  project_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  initial_commit text NOT NULL CHECK (initial_commit ~ '^[0-9a-f]{40}$'),
  ready_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id)
);

ALTER TABLE project_repositories ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_repositories FORCE ROW LEVEL SECURITY;
CREATE POLICY project_repositories_isolation ON project_repositories
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Recorded once and kept: no UPDATE or DELETE.
GRANT SELECT, INSERT ON project_repositories TO crewboard_app;
