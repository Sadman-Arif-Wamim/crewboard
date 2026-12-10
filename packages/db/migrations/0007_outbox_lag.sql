-- The dispatcher's lag (ADR 0021): how long the oldest undelivered event has waited, in seconds,
-- or 0 when none is waiting. Measured against the database's own clock, the same clock that set
-- created_at, so no other machine's clock is involved. It reads every organization's outbox, so
-- like crewboard_outbox_backlog it runs as its owner, and returns one number, never an event.
CREATE FUNCTION public.crewboard_outbox_lag_seconds()
  RETURNS double precision
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  lag double precision;
BEGIN
  -- FORCE ROW LEVEL SECURITY applies to an owner that is neither a superuser nor BYPASSRLS, and
  -- would make this report no lag without saying so.
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'public.crewboard_outbox_lag_seconds must be owned by a role that bypasses row-level security';
  END IF;

  -- clock_timestamp(), not now(): now() is when the transaction began.
  SELECT coalesce(extract(epoch FROM pg_catalog.clock_timestamp() - min(queued.created_at)), 0)
    INTO lag
    FROM public.outbox AS queued
    WHERE queued.delivered_at IS NULL;
  RETURN lag;
END
$$;

-- Functions are executable by PUBLIC by default; only the application may run this one.
REVOKE EXECUTE ON FUNCTION public.crewboard_outbox_lag_seconds() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crewboard_outbox_lag_seconds() TO crewboard_app;
