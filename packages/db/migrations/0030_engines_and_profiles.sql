-- Agent engines and profiles (ADR 0043). A runner says by name which engines it can start; an
-- organization's profile says which engines may fill each role; a job records the role it needs and
-- the engine that ran it. Names only: no command, argument or variable ever reaches the database.
--
-- Expand-only: a new table, and columns that are nullable or have a default. A runner or a worker
-- of the previous release writes none of them, so a runner has the simulated agent alone, and a
-- job without a role gets it from its brief or its stage's name, as the claim query reads it.

-- What the runner said when it asked to pair, for the runner its claim creates.
ALTER TABLE runner_pairings
  ADD COLUMN engines text[] NOT NULL DEFAULT '{sim}'
    CONSTRAINT runner_pairings_engines_bounded CHECK (cardinality(engines) <= 32);
-- What it said with its last claim. Empty when no engine on its machine works.
ALTER TABLE runners
  ADD COLUMN engines text[] NOT NULL DEFAULT '{sim}'
    CONSTRAINT runners_engines_bounded CHECK (cardinality(engines) <= 32);
GRANT UPDATE (engines) ON runners TO crewboard_app;

ALTER TABLE stage_jobs
  ADD COLUMN role text,
  -- The engine of the job's last claim; null before one, and for claims before engines were
  -- recorded. A job given back to the queue keeps it until the next claim.
  ADD COLUMN engine text;
-- Added without scanning the table, then checked.
ALTER TABLE stage_jobs
  ADD CONSTRAINT stage_jobs_role_known CHECK (role IN ('planner', 'builder', 'qa')) NOT VALID,
  ADD CONSTRAINT stage_jobs_engine_name CHECK (engine ~ '^[a-z][a-z0-9-]{0,31}$') NOT VALID;
ALTER TABLE stage_jobs VALIDATE CONSTRAINT stage_jobs_role_known;
ALTER TABLE stage_jobs VALIDATE CONSTRAINT stage_jobs_engine_name;
GRANT INSERT (role) ON stage_jobs TO crewboard_app;
GRANT UPDATE (engine) ON stage_jobs TO crewboard_app;

-- One row for an organization whose admin edited its profile; none means the simulated agent in
-- every role. Each list is in order of preference.
CREATE TABLE agent_profiles (
  org_id uuid PRIMARY KEY REFERENCES organizations (id),
  -- One more with every edit, so an edit of an older reading is refused.
  revision integer NOT NULL CHECK (revision >= 1),
  planner text[] NOT NULL CHECK (cardinality(planner) BETWEEN 1 AND 8),
  builder text[] NOT NULL CHECK (cardinality(builder) BETWEEN 1 AND 8),
  qa text[] NOT NULL CHECK (cardinality(qa) BETWEEN 1 AND 8),
  updated_by uuid NOT NULL REFERENCES users (id),
  updated_at timestamptz NOT NULL
);

ALTER TABLE agent_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_profiles_isolation ON agent_profiles
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

GRANT SELECT, INSERT ON agent_profiles TO crewboard_app;
GRANT UPDATE (revision, planner, builder, qa, updated_by, updated_at) ON agent_profiles
  TO crewboard_app;
