-- Wakes listeners when an outbox row is written (ADR 0021). Postgres sends a notification only
-- when its transaction commits, never for a rollback, and folds identical ones in a transaction
-- into one. The payload is the organization's ID and nothing else: a hint, never data.

-- Runs as the inserting role; crewboard_app may notify without further grants.
CREATE FUNCTION public.crewboard_notify_outbox() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_catalog.pg_notify('crewboard_outbox', NEW.org_id::text);
  RETURN NULL;
END
$$;

-- Only the trigger calls it; firing a trigger does not check this privilege.
REVOKE EXECUTE ON FUNCTION public.crewboard_notify_outbox() FROM PUBLIC;

CREATE TRIGGER outbox_notify
  AFTER INSERT ON public.outbox
  FOR EACH ROW
  EXECUTE FUNCTION public.crewboard_notify_outbox();
