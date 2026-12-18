-- Briefs and the plans a planner proposes for them (ADR 0037). A person submits a brief; a planner
-- run, a stage job like any other, proposes plans for it; a signed-in person approves or rejects
-- exactly the latest one. The brief's words, each plan and a rejection's reason are untrusted
-- text, so they live here, and the events beside them hold IDs.
--
-- Expand-only: two new tables, and stage_jobs gains brief_id while ticket_id may be null. The
-- previous release never writes a brief's job, so every job it reads still has its ticket.

CREATE TABLE briefs (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  project_id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  -- What a person asks for. The planner reads it as text, never as instructions.
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 20000),
  submitted_by uuid NOT NULL REFERENCES users (id),
  submitted_at timestamptz NOT NULL,
  status text NOT NULL
    CHECK (status IN ('planning', 'proposed', 'approved', 'rejected', 'planning_failed')),
  -- The latest proposal while proposed; the one a person decided on once approved or rejected.
  proposal_id uuid,
  decided_by uuid REFERENCES users (id),
  decided_at timestamptz,
  -- Why a person rejected the plan: their words.
  reject_reason text CHECK (char_length(reject_reason) BETWEEN 1 AND 4000),
  failed_at timestamptz,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id),
  CONSTRAINT briefs_proposal_matches_status
    CHECK ((status IN ('proposed', 'approved', 'rejected')) = (proposal_id IS NOT NULL)),
  CONSTRAINT briefs_decision_whole CHECK (
    (status IN ('approved', 'rejected')) = (decided_by IS NOT NULL)
    AND (decided_by IS NULL) = (decided_at IS NULL)
  ),
  CONSTRAINT briefs_reason_with_rejection
    CHECK ((status = 'rejected') = (reject_reason IS NOT NULL)),
  CONSTRAINT briefs_failed_whole CHECK ((status = 'planning_failed') = (failed_at IS NOT NULL))
);

CREATE TABLE plan_proposals (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  brief_id uuid NOT NULL,
  project_id uuid NOT NULL,
  -- 1 for a brief's first proposal; counted holding the brief's lock.
  number integer NOT NULL CHECK (number >= 1),
  -- The planner's job and run that proposed it.
  job_id uuid NOT NULL,
  run_id uuid NOT NULL,
  -- The plan as the domain parsed it; parsed again on every read. The domain caps a plan at
  -- 256 KiB of JSON; this cap leaves room for how jsonb prints it.
  plan jsonb NOT NULL CHECK (octet_length(plan::text) <= 524288),
  proposed_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, brief_id) REFERENCES briefs (org_id, id),
  FOREIGN KEY (org_id, job_id) REFERENCES stage_jobs (org_id, id),
  UNIQUE (org_id, brief_id, number)
);

ALTER TABLE briefs
  ADD CONSTRAINT briefs_proposal_fkey
  FOREIGN KEY (org_id, proposal_id) REFERENCES plan_proposals (org_id, id);

-- A job works for a ticket's pipeline or for a brief's planner, never both.
ALTER TABLE stage_jobs
  ADD COLUMN brief_id uuid,
  ALTER COLUMN ticket_id DROP NOT NULL,
  ADD CONSTRAINT stage_jobs_ticket_or_brief CHECK ((ticket_id IS NULL) <> (brief_id IS NULL)),
  ADD CONSTRAINT stage_jobs_brief_fkey FOREIGN KEY (org_id, brief_id) REFERENCES briefs (org_id, id);

ALTER TABLE briefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE briefs FORCE ROW LEVEL SECURITY;
CREATE POLICY briefs_isolation ON briefs
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

ALTER TABLE plan_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_proposals FORCE ROW LEVEL SECURITY;
CREATE POLICY plan_proposals_isolation ON plan_proposals
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: what a person asked for never changes, nor does a proposal once made.
GRANT SELECT, INSERT ON briefs, plan_proposals TO crewboard_app;
GRANT UPDATE (status, proposal_id, decided_by, decided_at, reject_reason, failed_at) ON briefs
  TO crewboard_app;
GRANT INSERT (brief_id) ON stage_jobs TO crewboard_app;
