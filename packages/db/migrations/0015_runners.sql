-- Runner pairing (ADR 0026). Requests to pair and the runners they create belong to an
-- organization, under its row-level security. Every secret is stored only as its SHA-256 hash:
-- the code a person types, the secret a runner polls with, and the runner's credential.

CREATE TABLE runners (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id),
  -- Untrusted: the runner chose it. The domain also refuses control characters and characters
  -- that reorder text.
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  credential_hash bytea NOT NULL UNIQUE CHECK (octet_length(credential_hash) = 32),
  approved_by uuid NOT NULL REFERENCES users (id),
  paired_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  -- A revoked runner stays, for audit; its credential no longer finds it.
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users (id),
  CHECK (last_seen_at >= paired_at),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  UNIQUE (org_id, id)
);

CREATE TABLE runner_pairings (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  code_hash bytea NOT NULL CHECK (octet_length(code_hash) = 32),
  poll_secret_hash bytea NOT NULL CHECK (octet_length(poll_secret_hash) = 32),
  requested_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  failed_code_attempts integer NOT NULL DEFAULT 0 CHECK (failed_code_attempts BETWEEN 0 AND 5),
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  claimed_at timestamptz,
  runner_id uuid,
  CHECK (expires_at > requested_at),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK (claimed_at IS NULL OR approved_at IS NOT NULL),
  CHECK ((claimed_at IS NULL) = (runner_id IS NULL)),
  -- Claiming marks the request first, which is what stops two claims, then inserts the runner
  -- in the same transaction, so the reference is checked at commit.
  FOREIGN KEY (org_id, runner_id) REFERENCES runners (org_id, id) DEFERRABLE INITIALLY DEFERRED
);
-- Counting an organization's waiting requests, and clearing its expired ones.
CREATE INDEX runner_pairings_unclaimed_idx ON runner_pairings (org_id, expires_at)
  WHERE claimed_at IS NULL;

ALTER TABLE runners ENABLE ROW LEVEL SECURITY;
ALTER TABLE runners FORCE ROW LEVEL SECURITY;
CREATE POLICY runners_isolation ON runners
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

ALTER TABLE runner_pairings ENABLE ROW LEVEL SECURITY;
ALTER TABLE runner_pairings FORCE ROW LEVEL SECURITY;
CREATE POLICY runner_pairings_isolation ON runner_pairings
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege. Runners: paired, read, seen and revoked; never deleted.
GRANT SELECT, INSERT ON runners TO crewboard_app;
GRANT UPDATE (last_seen_at, revoked_at, revoked_by) ON runners TO crewboard_app;
-- Requests: made, read, approved, claimed, and expired ones cleared.
GRANT SELECT, INSERT, DELETE ON runner_pairings TO crewboard_app;
GRANT UPDATE (failed_code_attempts, approved_by, approved_at, claimed_at, runner_id)
  ON runner_pairings TO crewboard_app;
