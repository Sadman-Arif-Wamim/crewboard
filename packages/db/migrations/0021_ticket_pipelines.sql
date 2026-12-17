-- What the ticket pipeline writes (ADRs 0032, 0033): a ticket's state, and the stage jobs it
-- creates and abandons.
--
-- Expand-only. The previous release reads no ticket but a draft, so nothing starts a pipeline
-- until every process runs this one.

-- A ticket's state: what each status carries, as the domain's ticket types do.
ALTER TABLE tickets
  -- The build or QA run working on it.
  ADD COLUMN run_id uuid,
  -- When it got its status; null while it is a draft, which has only its creation time.
  ADD COLUMN status_since timestamptz,
  ADD COLUMN approved_by uuid REFERENCES users (id),
  ADD COLUMN block_reason text CHECK (length(block_reason) BETWEEN 1 AND 1000);

ALTER TABLE tickets
  ADD CONSTRAINT tickets_run_matches_status
    CHECK ((status IN ('InProgress', 'InQa')) = (run_id IS NOT NULL)),
  ADD CONSTRAINT tickets_since_matches_status CHECK ((status <> 'Draft') = (status_since IS NOT NULL)),
  ADD CONSTRAINT tickets_approver_matches_status CHECK ((status = 'Done') = (approved_by IS NOT NULL)),
  ADD CONSTRAINT tickets_reason_matches_status
    CHECK ((status = 'Blocked') = (block_reason IS NOT NULL));

-- Architecture rule 1, kept by the database as well as the application: a status changes only as
-- a domain transition changes it. The pairs are the domain's ticketStatusChanges, and an
-- integration test holds the two lists to each other. It binds every role, the owner included.
CREATE FUNCTION crewboard_check_ticket_status_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (OLD.status, NEW.status) IN (
    ('Draft', 'Ready'),
    ('Ready', 'InProgress'), ('Ready', 'Blocked'),
    ('InProgress', 'InQa'), ('InProgress', 'InReview'), ('InProgress', 'Blocked'),
    ('InQa', 'InProgress'), ('InQa', 'InReview'), ('InQa', 'Blocked'),
    ('InReview', 'InProgress'), ('InReview', 'Done'), ('InReview', 'Blocked'),
    ('Blocked', 'Ready')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'A ticket cannot change from % to %.', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'tickets_status_change', TABLE = 'tickets';
END
$$;

CREATE TRIGGER tickets_status_change
  BEFORE UPDATE ON tickets
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION crewboard_check_ticket_status_change();

-- Still no INSERT on status: a new ticket is always a draft.
GRANT UPDATE (status, run_id, status_since, approved_by, block_reason) ON tickets
  TO crewboard_app;

-- A job can also end without a result, when its lease runs out or the pipeline moves on.
ALTER TABLE stage_jobs DROP CONSTRAINT stage_jobs_status_check;
ALTER TABLE stage_jobs
  ADD CONSTRAINT stage_jobs_status_check
    CHECK (status IN ('queued', 'leased', 'completed', 'abandoned')),
  ADD COLUMN abandoned_at timestamptz,
  ADD COLUMN abandon_reason text CHECK (abandon_reason IN ('lease_expired', 'superseded')),
  -- The run of the same ticket whose branch holds base_commit; null when it is on main.
  ADD COLUMN base_run_id uuid,
  -- What the last check of the ticket's work found, for the agent.
  ADD COLUMN notes text CHECK (length(notes) BETWEEN 1 AND 20000),
  -- Names the attempt of the Temporal activity waiting for this job (ADR 0032). Opaque.
  ADD COLUMN task_token bytea CHECK (octet_length(task_token) BETWEEN 1 AND 8192);

ALTER TABLE stage_jobs
  ADD CONSTRAINT stage_jobs_abandoned_whole CHECK (
    (status = 'abandoned') = (abandoned_at IS NOT NULL AND abandon_reason IS NOT NULL)
    AND (abandoned_at IS NULL) = (abandon_reason IS NULL)
  );

-- Claiming: an organization's open jobs, oldest first. Replaces stage_jobs_claimable_idx, which
-- would also hold every abandoned job and which a later contract migration drops.
CREATE INDEX stage_jobs_open_idx ON stage_jobs (org_id, queued_at, id)
  WHERE status IN ('queued', 'leased');

GRANT INSERT (
  id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, base_run_id, queued_at,
  status, fencing_token, notes, task_token
) ON stage_jobs TO crewboard_app;
GRANT UPDATE (abandoned_at, abandon_reason) ON stage_jobs TO crewboard_app;
