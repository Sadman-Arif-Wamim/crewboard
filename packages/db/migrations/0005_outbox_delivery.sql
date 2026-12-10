-- Delivering the outbox (ADR 0021): a delivery mark, an index on what is left to deliver, and the
-- one cross-organization read the dispatcher needs.

-- Set in the transaction that hands the event to every consumer. Delivered rows stay, for now.
ALTER TABLE outbox ADD COLUMN delivered_at timestamptz;

-- Finds one organization's undelivered rows, and each organization's oldest, without scanning
-- what was delivered. Delivery order is the events' seq, which a batch sorts after the join.
CREATE INDEX outbox_undelivered_idx ON outbox (org_id, created_at) WHERE delivered_at IS NULL;

GRANT UPDATE (delivered_at) ON outbox TO crewboard_app;

-- Which organizations have undelivered events, oldest first, and when the oldest was queued.
-- Row-level security shows crewboard_app one organization at a time, so this runs as its owner.
-- It returns organization IDs and times only, never an event.
CREATE FUNCTION public.crewboard_outbox_backlog(max_orgs integer)
  RETURNS TABLE (org_id uuid, oldest_created_at timestamptz)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- FORCE ROW LEVEL SECURITY applies to an owner that is neither a superuser nor BYPASSRLS, and
  -- would make this find nothing without saying so.
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'public.crewboard_outbox_backlog must be owned by a role that bypasses row-level security';
  END IF;
  IF max_orgs IS NULL OR max_orgs < 1 OR max_orgs > 10000 THEN
    RAISE EXCEPTION 'expected a number of organizations from 1 to 10000';
  END IF;

  RETURN QUERY
    SELECT queued.org_id, min(queued.created_at)
    FROM public.outbox AS queued
    WHERE queued.delivered_at IS NULL
    GROUP BY queued.org_id
    ORDER BY min(queued.created_at), queued.org_id
    LIMIT max_orgs;
END
$$;

-- Functions are executable by PUBLIC by default; only the application may run this one.
REVOKE EXECUTE ON FUNCTION public.crewboard_outbox_backlog(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crewboard_outbox_backlog(integer) TO crewboard_app;
