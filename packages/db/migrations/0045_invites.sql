-- Invites to an organization (ADR 0060). An admin's browser makes a link's token and sends only its
-- SHA-256 hash, so nobody can join with what this table or a backup holds. A link lets one person
-- join, until it expires or is revoked. Expand only.
--
-- The references to users come before the one to organizations. Each locks the table it names, and a
-- sign-up writes the two in this order, so neither waits for the other while holding what it needs.
CREATE TABLE invites (
  id uuid PRIMARY KEY,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_by uuid NOT NULL REFERENCES users (id),
  used_by uuid REFERENCES users (id),
  revoked_by uuid REFERENCES users (id),
  org_id uuid NOT NULL REFERENCES organizations (id),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK ((used_by IS NULL) = (used_at IS NULL)),
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL)),
  CHECK (used_at IS NULL OR revoked_at IS NULL)
);
-- The open ones, in the order they are listed.
CREATE INDEX invites_open_idx ON invites (org_id, expires_at, id)
  WHERE used_at IS NULL AND revoked_at IS NULL;

ALTER TABLE invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE invites FORCE ROW LEVEL SECURITY;
CREATE POLICY invites_isolation ON invites
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: an invite is made, then used or revoked, and never changed otherwise.
GRANT SELECT, INSERT ON invites TO crewboard_app;
GRANT UPDATE (used_by, used_at, revoked_by, revoked_at) ON invites TO crewboard_app;

-- Whoever opens a link names no organization: the link is what finds it. The hash of the link's token,
-- set with set_config('crewboard.invite_token_hash', ..., true) as hexadecimal digits. Unset, it is
-- NULL, so the policies below match nothing.
CREATE FUNCTION public.crewboard_current_invite_token_hash() RETURNS bytea
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT decode(nullif(current_setting('crewboard.invite_token_hash', true), ''), 'hex') $$;

GRANT EXECUTE ON FUNCTION public.crewboard_current_invite_token_hash() TO crewboard_app;

-- The hash shows its one invite, to read only, and only while nobody used or revoked it. Whoever used
-- it still finds it, so that joining twice is answered like joining once.
CREATE POLICY invites_of_current_token ON invites
  FOR SELECT
  USING (
    token_hash = public.crewboard_current_invite_token_hash()
    AND revoked_at IS NULL
    AND (used_by IS NULL OR used_by = public.crewboard_current_user_id())
  );

-- And the organization that invite is for. This reads invites under the policies above.
CREATE POLICY organizations_of_current_invite ON organizations
  FOR SELECT
  USING (
    EXISTS (
      SELECT FROM public.invites AS invite
      WHERE invite.org_id = organizations.id
        AND invite.token_hash = public.crewboard_current_invite_token_hash()
    )
  );
