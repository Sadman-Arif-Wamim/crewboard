-- Which labels each ticket has (ADR 0058). Like a blocker, a label never leaves its project: the foreign
-- keys name the project on both sides.
CREATE TABLE ticket_labels (
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  label_key text NOT NULL,
  PRIMARY KEY (org_id, ticket_id, label_key),
  FOREIGN KEY (org_id, project_id, ticket_id) REFERENCES tickets (org_id, project_id, id),
  FOREIGN KEY (org_id, project_id, label_key) REFERENCES project_labels (org_id, project_id, key)
);

-- Whether any ticket still has a label.
CREATE INDEX ticket_labels_label_idx ON ticket_labels (org_id, project_id, label_key);

ALTER TABLE ticket_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_labels FORCE ROW LEVEL SECURITY;
CREATE POLICY ticket_labels_isolation ON ticket_labels
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: a label is put on a ticket or taken off, never changed.
GRANT SELECT, INSERT, DELETE ON ticket_labels TO crewboard_app;
