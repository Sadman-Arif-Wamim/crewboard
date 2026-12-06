-- Idempotency keys scoped to the caller, with the response headers a replay needs (ADR 0018).
-- Replaces idempotency_keys, whose primary key (org_id, key) lets two callers in one organization
-- collide. Nothing writes to idempotency_keys; a later contract migration drops it.

-- One row per completed write. The row is inserted in the same transaction as the write, so a
-- row that exists always holds the response; a request still running holds an advisory lock
-- on its scope and key instead, and a repeat that cannot take the lock gets 409.
CREATE TABLE public.idempotency_records (
  org_id uuid NOT NULL REFERENCES public.organizations (id),
  -- Who sent the request, so two callers that choose the same key never share a response.
  principal_kind text NOT NULL CHECK (principal_kind ~ '^[a-z][a-z_]{0,31}$'),
  principal_id uuid NOT NULL,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
  response_status smallint NOT NULL CHECK (response_status BETWEEN 200 AND 599),
  -- Only allowlisted headers are replayed; anything else could carry data from the first
  -- request that a replay must not repeat. Adding a header to the allowlist changes this check.
  response_headers jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(response_headers) = 'object'
    AND response_headers - ARRAY['location'] = '{}'::jsonb
  ),
  -- NULL for a response without a body, such as 204.
  response_body jsonb,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, principal_kind, principal_id, key),
  CHECK (expires_at > created_at)
);
CREATE INDEX idempotency_records_expires_at_idx ON public.idempotency_records (expires_at);

ALTER TABLE public.idempotency_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idempotency_records FORCE ROW LEVEL SECURITY;
CREATE POLICY idempotency_records_isolation ON public.idempotency_records
  USING (org_id = public.crewboard_current_org_id())
  WITH CHECK (org_id = public.crewboard_current_org_id());

-- UPDATE replaces an expired record whose key is used again before the cleanup removes it.
GRANT SELECT, INSERT, UPDATE ON public.idempotency_records TO crewboard_app;

-- Removes expired records of every organization, which row-level security stops crewboard_app
-- from doing itself. SECURITY DEFINER runs it as its owner, the migration role; the search_path
-- is pinned and every name is schema-qualified, so callers cannot redirect what it touches.
CREATE FUNCTION public.crewboard_delete_expired_idempotency_records(
  expired_before timestamptz,
  max_rows integer
) RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  deleted integer;
BEGIN
  -- FORCE ROW LEVEL SECURITY applies to an owner that is neither a superuser nor BYPASSRLS, and
  -- would make this delete nothing without saying so.
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'public.crewboard_delete_expired_idempotency_records must be owned by a role that bypasses row-level security';
  END IF;
  IF expired_before IS NULL OR max_rows IS NULL OR max_rows < 1 OR max_rows > 10000 THEN
    RAISE EXCEPTION 'expected an expiry time and a batch size from 1 to 10000';
  END IF;

  DELETE FROM public.idempotency_records AS record
  USING (
    SELECT org_id, principal_kind, principal_id, key
    FROM public.idempotency_records
    WHERE expires_at <= expired_before
    ORDER BY expires_at
    LIMIT max_rows
    -- A record a request is replacing right now is left for the next batch.
    FOR UPDATE SKIP LOCKED
  ) AS expired
  WHERE record.org_id = expired.org_id
    AND record.principal_kind = expired.principal_kind
    AND record.principal_id = expired.principal_id
    AND record.key = expired.key;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END
$$;

-- Functions are executable by PUBLIC by default; only the application may run this one.
REVOKE EXECUTE ON FUNCTION public.crewboard_delete_expired_idempotency_records(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crewboard_delete_expired_idempotency_records(timestamptz, integer) TO crewboard_app;
