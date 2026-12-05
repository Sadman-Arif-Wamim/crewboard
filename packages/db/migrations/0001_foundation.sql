-- Tenancy, the hash-chained event log, the outbox and idempotency keys (ADRs 0003, 0009, 0010, 0014).

-- The role the application connects as. It owns nothing, cannot bypass row-level security and
-- is never a superuser; the server refuses to start otherwise. Deployments create it with LOGIN
-- and a password first (deploy/compose/postgres/init/20-crewboard-app.sql); elsewhere it is
-- created here without LOGIN, so the grants below always have a role to name.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'crewboard_app') THEN
    CREATE ROLE crewboard_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO crewboard_app;

-- The organization a transaction acts for, set with set_config('crewboard.org_id', ..., true).
-- Unset, it is NULL, so every policy below matches nothing: a forgotten setting fails closed.
CREATE FUNCTION crewboard_current_org_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('crewboard.org_id', true), '')::uuid $$;

CREATE TABLE organizations (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- People belong to several organizations, and sign-in finds a user before any organization is
-- chosen, so users are global: no org_id and no row-level security.
CREATE TABLE users (
  id uuid PRIMARY KEY,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  org_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid NOT NULL REFERENCES users (id),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX memberships_user_id_idx ON memberships (user_id);

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Lets later tables reference a project together with its organization.
  UNIQUE (org_id, id)
);

-- One row per organization: the end of its hash chain. Appends lock this row, which serializes
-- them per organization and keeps seq gapless. last_seq 0 with a zero hash is the empty chain.
CREATE TABLE org_event_heads (
  org_id uuid PRIMARY KEY REFERENCES organizations (id),
  last_seq bigint NOT NULL CHECK (last_seq >= 0),
  last_hash bytea NOT NULL CHECK (octet_length(last_hash) = 32)
);

-- Append-only. hash = SHA-256(prev_hash || RFC 8785 canonical JSON of the envelope); ADR 0017
-- says exactly which fields the envelope holds and in what form.
CREATE TABLE events (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations (id),
  seq bigint NOT NULL CHECK (seq >= 1),
  type text NOT NULL CHECK (length(type) BETWEEN 1 AND 100),
  version integer NOT NULL CHECK (version >= 1),
  -- Whole milliseconds, so the stored value is exactly the one the hash covers.
  occurred_at timestamptz NOT NULL CHECK (date_trunc('milliseconds', occurred_at) = occurred_at),
  actor jsonb NOT NULL,
  trace_id text NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  payload jsonb NOT NULL,
  prev_hash bytea NOT NULL CHECK (octet_length(prev_hash) = 32),
  hash bytea NOT NULL CHECK (octet_length(hash) = 32),
  UNIQUE (org_id, seq)
);

-- Written in the same transaction as its event; the dispatcher delivers it at least once.
CREATE TABLE outbox (
  event_id uuid PRIMARY KEY REFERENCES events (id),
  org_id uuid NOT NULL REFERENCES organizations (id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A response is recorded once the first request finishes; until then a repeat gets 409.
CREATE TABLE idempotency_keys (
  org_id uuid NOT NULL REFERENCES organizations (id),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
  response_status smallint CHECK (response_status BETWEEN 100 AND 599),
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, key),
  CHECK (response_body IS NULL OR response_status IS NOT NULL),
  CHECK (expires_at > created_at)
);
CREATE INDEX idempotency_keys_expires_at_idx ON idempotency_keys (expires_at);

-- Row-level security on every organization-scoped table. FORCE applies it to the table owner
-- too; only superusers and BYPASSRLS roles escape it, and the application is neither.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY organizations_isolation ON organizations
  USING (id = crewboard_current_org_id())
  WITH CHECK (id = crewboard_current_org_id());

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_isolation ON memberships
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY projects_isolation ON projects
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

ALTER TABLE org_event_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_event_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY org_event_heads_isolation ON org_event_heads
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY events_isolation ON events
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

ALTER TABLE outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_isolation ON outbox
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY idempotency_keys_isolation ON idempotency_keys
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege. Events can be read and appended, never changed or removed (ADR 0003).
GRANT SELECT, INSERT, UPDATE ON organizations TO crewboard_app;
GRANT SELECT, INSERT, UPDATE ON users TO crewboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON memberships TO crewboard_app;
GRANT SELECT, INSERT, UPDATE ON projects TO crewboard_app;
GRANT SELECT, INSERT, UPDATE ON org_event_heads TO crewboard_app;
GRANT SELECT, INSERT ON events TO crewboard_app;
GRANT SELECT, INSERT ON outbox TO crewboard_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO crewboard_app;
GRANT EXECUTE ON FUNCTION crewboard_current_org_id() TO crewboard_app;
