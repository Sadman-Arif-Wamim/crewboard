-- Tickets (P1-10). A ticket belongs to a project of its organization. Title, description and lane
-- follow the domain's parsers; the checks here repeat their limits.
CREATE TABLE tickets (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description text NOT NULL CHECK (length(description) <= 10000),
  -- QA is not a lane but a pipeline stage every ticket goes through.
  lane text NOT NULL CHECK (lane IN ('backend', 'frontend', 'infra', 'docs')),
  -- Architecture rule 1: status is only ever the result of a domain transition. The application
  -- cannot write this column at all (see the grants below), so a new ticket is always a draft.
  -- The issue that stores transitions grants UPDATE on the columns holding a ticket's state.
  status text NOT NULL DEFAULT 'Draft'
    CHECK (status IN ('Draft', 'Ready', 'InProgress', 'InQa', 'InReview', 'Done', 'Blocked')),
  created_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id),
  -- Lets later tables, such as dependency edges, reference a ticket with its organization.
  UNIQUE (org_id, id)
);

ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY tickets_isolation ON tickets
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: the application reads tickets and inserts new ones without naming status.
-- Nothing it may do updates or deletes a ticket yet.
GRANT SELECT ON tickets TO crewboard_app;
GRANT INSERT (id, org_id, project_id, title, description, lane, created_at) ON tickets
  TO crewboard_app;
