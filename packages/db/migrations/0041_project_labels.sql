-- A project's labels (ADR 0058). 0042 says which tickets have them: a file of its own, so that no
-- migration locks projects and tickets together. Whoever creates a ticket locks both too, and the two
-- could wait for each other.
--
-- `key` is what tells labels apart, so that Bug and bug are one label; the domain makes it from the
-- name. A label exists while a ticket has it. Whoever changes labels holds the project's row, as for
-- blockers, so the limits on their number hold and an unused one is removed safely.
CREATE TABLE project_labels (
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  key text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 100),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 30),
  PRIMARY KEY (org_id, project_id, key),
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id)
);

ALTER TABLE project_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_labels FORCE ROW LEVEL SECURITY;
CREATE POLICY project_labels_isolation ON project_labels
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: a label is added or removed, never changed.
GRANT SELECT, INSERT, DELETE ON project_labels TO crewboard_app;
