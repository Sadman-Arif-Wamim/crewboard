-- People's reviews of tickets' work at human stages (ADR 0036). A pipeline opens a review on the
-- exact commit its work stands at; a signed-in person decides on that commit only; a review the
-- ticket leaves without a decision is closed. A person's comment is their words, so it lives here,
-- and the events beside it hold IDs.
--
-- Expand-only: a new table and its indexes, which the previous release does not use.

CREATE TABLE ticket_reviews (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  -- The human stage, by the pipeline file's rule for names.
  stage text NOT NULL CHECK (stage ~ '^[a-z][a-z0-9-]{0,31}$'),
  -- The run whose branch holds work_commit; null when no run changed anything yet.
  run_id uuid,
  -- The work under review. A decision counts only on exactly this commit.
  work_commit text NOT NULL CHECK (work_commit ~ '^[0-9a-f]{40}$'),
  -- Where the ticket's work left main: the reviewed diff runs from here to work_commit.
  base_commit text NOT NULL CHECK (base_commit ~ '^[0-9a-f]{40}$'),
  opened_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'decided', 'closed')),
  decision text CHECK (decision IN ('approved', 'changes_requested')),
  -- What the person asked to change: untrusted text, which the next build's agent receives.
  comment text CHECK (char_length(comment) BETWEEN 1 AND 4000),
  decided_by uuid REFERENCES users (id),
  decided_at timestamptz,
  closed_at timestamptz,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, project_id, ticket_id) REFERENCES tickets (org_id, project_id, id),
  CONSTRAINT ticket_reviews_decision_whole CHECK (
    (status = 'decided') = (decision IS NOT NULL)
    AND (decision IS NULL) = (decided_by IS NULL)
    AND (decision IS NULL) = (decided_at IS NULL)
  ),
  CONSTRAINT ticket_reviews_comment_with_changes
    CHECK ((comment IS NOT NULL) = (decision IS NOT DISTINCT FROM 'changes_requested')),
  CONSTRAINT ticket_reviews_closed_whole CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);

-- A ticket waits on at most one review at a time. Also finds that review for a decision.
CREATE UNIQUE INDEX ticket_reviews_one_open ON ticket_reviews (org_id, ticket_id)
  WHERE status = 'open';

-- A ticket's latest review, for the review screen.
CREATE INDEX ticket_reviews_ticket_idx ON ticket_reviews (org_id, ticket_id, opened_at, id);

ALTER TABLE ticket_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY ticket_reviews_isolation ON ticket_reviews
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: what a review was opened on never changes; only its ending is written.
GRANT SELECT, INSERT ON ticket_reviews TO crewboard_app;
GRANT UPDATE (status, decision, comment, decided_by, decided_at, closed_at) ON ticket_reviews
  TO crewboard_app;
