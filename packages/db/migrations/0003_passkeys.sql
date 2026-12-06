-- Passkey sign-in: credentials, single-use challenges and sessions (ADR 0020). Expand only.

-- Passkeys, challenges and sessions belong to a person, not to an organization: sign-in finds
-- them before any organization is chosen, and a person belongs to several. Like users, they
-- have no org_id and no row-level security.

-- The person a transaction acts for, set with set_config('crewboard.user_id', ..., true) before
-- an organization is chosen. Unset, it is NULL, so the policies below match nothing.
CREATE FUNCTION public.crewboard_current_user_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('crewboard.user_id', true), '')::uuid $$;

GRANT EXECUTE ON FUNCTION public.crewboard_current_user_id() TO crewboard_app;

-- A signed-in person may read their own memberships, and the organizations they belong to, so
-- they can choose which organization to act for. Writes still need that organization's policy.
CREATE POLICY memberships_of_current_user ON public.memberships
  FOR SELECT
  USING (user_id = public.crewboard_current_user_id());

CREATE POLICY organizations_of_current_user ON public.organizations
  FOR SELECT
  USING (
    EXISTS (
      SELECT FROM public.memberships AS membership
      WHERE membership.org_id = organizations.id
        AND membership.user_id = public.crewboard_current_user_id()
    )
  );

CREATE TABLE public.passkey_credentials (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.users (id),
  -- Unique across every person: a credential can be registered once, which is what stops a
  -- retried sign-up from creating a second account.
  credential_id bytea NOT NULL UNIQUE CHECK (octet_length(credential_id) BETWEEN 1 AND 1023),
  -- COSE-encoded.
  public_key bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 1 AND 4096),
  sign_count bigint NOT NULL CHECK (sign_count BETWEEN 0 AND 4294967295),
  transports text[] NOT NULL DEFAULT '{}' CHECK (
    transports <@ ARRAY['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']::text[]
  ),
  created_at timestamptz NOT NULL,
  last_used_at timestamptz
);
CREATE INDEX passkey_credentials_user_id_idx ON public.passkey_credentials (user_id);

-- Each challenge completes one ceremony, once: completing it deletes the row. A sign-up
-- challenge holds the ID and display name of the person it will create, who has no row yet; an
-- add-passkey challenge holds the signed-in person it was issued to; a sign-in challenge holds
-- nobody.
CREATE TABLE public.webauthn_challenges (
  id uuid PRIMARY KEY,
  challenge bytea NOT NULL CHECK (octet_length(challenge) = 32),
  ceremony text NOT NULL CHECK (ceremony IN ('sign-up', 'sign-in', 'add-passkey')),
  user_id uuid,
  display_name text CHECK (length(display_name) BETWEEN 1 AND 200),
  expires_at timestamptz NOT NULL,
  CHECK (
    CASE ceremony
      WHEN 'sign-up' THEN user_id IS NOT NULL AND display_name IS NOT NULL
      WHEN 'sign-in' THEN user_id IS NULL AND display_name IS NULL
      WHEN 'add-passkey' THEN user_id IS NOT NULL AND display_name IS NULL
    END
  )
);
CREATE INDEX webauthn_challenges_expires_at_idx ON public.webauthn_challenges (expires_at);

-- Only a SHA-256 hash of each session token is stored, so reading this table signs nobody in.
-- A session is never reused: every sign-in inserts a new row.
CREATE TABLE public.sessions (
  id uuid PRIMARY KEY,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  user_id uuid NOT NULL REFERENCES public.users (id),
  -- The passkey that signed in. Removing it revokes the session first; the reference is then
  -- cleared, which only a revoked session allows.
  passkey_id uuid REFERENCES public.passkey_credentials (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (last_seen_at >= created_at),
  CHECK (passkey_id IS NOT NULL OR revoked_at IS NOT NULL)
);
CREATE INDEX sessions_user_id_idx ON public.sessions (user_id);
CREATE INDEX sessions_active_passkey_id_idx ON public.sessions (passkey_id)
  WHERE revoked_at IS NULL;

-- Least privilege: exactly what the identity store's statements need.
-- Passkeys: registered, read, locked while one is removed (FOR UPDATE needs UPDATE on a column),
-- updated only by sign-ins, and removed.
GRANT SELECT, INSERT, DELETE ON public.passkey_credentials TO crewboard_app;
GRANT UPDATE (sign_count, last_used_at) ON public.passkey_credentials TO crewboard_app;
-- Challenges: issued, then deleted when taken (once) or expired; never changed.
GRANT SELECT, INSERT, DELETE ON public.webauthn_challenges TO crewboard_app;
-- Sessions: started, read, touched and revoked, never deleted. Removing a passkey nulls
-- passkey_id through its foreign key, which runs as the table owner.
GRANT SELECT, INSERT ON public.sessions TO crewboard_app;
GRANT UPDATE (last_seen_at, revoked_at) ON public.sessions TO crewboard_app;
