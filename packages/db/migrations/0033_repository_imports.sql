-- Importing a repository a person already has into a project (ADR 0051). A project says at creation
-- that its repository will be imported; each try is then a row of its own, so a failed one can be
-- followed by another.
--
-- Expand-only: a column with a constant default, and a new table. The previous release creates no
-- such project. If one of its workers still runs beside a newer server, it gives an imported project
-- an empty repository, and the import is then refused: nothing is lost, and a new project works.

ALTER TABLE projects
  ADD COLUMN is_imported boolean NOT NULL DEFAULT false,
  -- An imported repository starts from what the person brings, never from a seed.
  ADD CONSTRAINT projects_imported_without_seed CHECK (NOT (is_imported AND seed IS NOT NULL));

CREATE TABLE project_imports (
  org_id uuid NOT NULL,
  -- UUIDv7, so a project's latest attempt is the one with the highest ID.
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('bundle')),
  -- The size of what was uploaded.
  bytes bigint NOT NULL CHECK (bytes >= 0),
  requested_by uuid NOT NULL REFERENCES users (id),
  requested_at timestamptz NOT NULL,
  -- From then on another attempt may replace this one, if it is still running.
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  phase text NOT NULL CHECK (phase IN ('queued', 'unpacking', 'checking', 'finishing')),
  -- A code from the domain's list, never what a tool printed.
  reason text CHECK (reason ~ '^[a-z][a-z_]{0,39}$'),
  ended_at timestamptz,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id),
  CONSTRAINT project_imports_ended_whole CHECK ((status = 'running') = (ended_at IS NULL)),
  CONSTRAINT project_imports_reason_with_failure CHECK ((status = 'failed') = (reason IS NOT NULL))
);

-- At most one attempt of a project runs at a time.
CREATE UNIQUE INDEX project_imports_one_running_idx
  ON project_imports (org_id, project_id) WHERE status = 'running';

-- The latest attempt of each project on a page.
CREATE INDEX project_imports_org_id_project_id_id_idx ON project_imports (org_id, project_id, id);

ALTER TABLE project_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY project_imports_isolation ON project_imports
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: who asked for what never changes, and no attempt is deleted.
GRANT SELECT, INSERT ON project_imports TO crewboard_app;
GRANT UPDATE (status, phase, reason, ended_at) ON project_imports TO crewboard_app;
