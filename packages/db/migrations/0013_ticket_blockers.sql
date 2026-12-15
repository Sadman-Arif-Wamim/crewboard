-- Ticket dependencies (P1-12): a row means the ticket cannot start until its blocker is done.
-- Edges never leave a project, and the database holds that itself: both ends are referenced as
-- (org_id, project_id, id), so a ticket of another project, or another organization, has no row
-- to point at. This unique constraint is what those foreign keys reference. It also serves every
-- query 0012's index served, which a later contract migration drops.
ALTER TABLE tickets
  ADD CONSTRAINT tickets_org_id_project_id_id_key UNIQUE (org_id, project_id, id);

-- The graph stays acyclic (architecture rule 5): the application checks each new edge against
-- the project's graph while holding the project row's lock, so edge changes in one project are
-- serialized. A cycle needs the whole graph to see, so no constraint here could check it.
CREATE TABLE ticket_blockers (
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  blocker_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  -- Also serves reading the blockers of a page of tickets: org_id = $1 AND ticket_id = ANY($2).
  PRIMARY KEY (org_id, ticket_id, blocker_id),
  CHECK (ticket_id <> blocker_id),
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id),
  FOREIGN KEY (org_id, project_id, ticket_id) REFERENCES tickets (org_id, project_id, id),
  FOREIGN KEY (org_id, project_id, blocker_id) REFERENCES tickets (org_id, project_id, id)
);

-- Loading a project's whole graph for the cycle check, on every change.
CREATE INDEX ticket_blockers_org_id_project_id_idx ON ticket_blockers (org_id, project_id);

ALTER TABLE ticket_blockers ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_blockers FORCE ROW LEVEL SECURITY;
CREATE POLICY ticket_blockers_isolation ON ticket_blockers
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: an edge is added or removed, never changed. Tickets are never deleted, so no
-- index backs the foreign key on blocker_id for deletes.
GRANT SELECT, DELETE ON ticket_blockers TO crewboard_app;
GRANT INSERT (org_id, project_id, ticket_id, blocker_id, created_at) ON ticket_blockers
  TO crewboard_app;
