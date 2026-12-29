-- Every ticket's number in its project (ADR 0057). With the project's key it makes the ticket's own,
-- such as DEMO-12.
--
-- Expand-only: a nullable column, which a trigger fills. The previous release inserts tickets without
-- naming it, and theirs get numbers too. A later contract migration makes the column NOT NULL; until
-- then a check says the same.
--
-- The first statement locks tickets until this migration commits, so no ticket can be added between
-- numbering the ones there are and creating the trigger. It writes nothing to projects: see 0038.
ALTER TABLE tickets ADD COLUMN number integer;

DO $$
BEGIN
  -- FORCE ROW LEVEL SECURITY applies to an owner that is neither a superuser nor BYPASSRLS, and
  -- would leave every ticket without a number.
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'tickets must be numbered by a role that bypasses row-level security';
  END IF;
END
$$;

-- In the order they were created. Those created at the same moment go by their ID, so the order is
-- always the same.
UPDATE tickets AS t
SET number = numbered.number
FROM (
  SELECT id, row_number() OVER (PARTITION BY org_id, project_id ORDER BY created_at, id) AS number
  FROM tickets
) AS numbered
WHERE t.id = numbered.id;

ALTER TABLE tickets
  ADD CONSTRAINT tickets_number_check CHECK (number IS NOT NULL AND number >= 1),
  ADD CONSTRAINT tickets_org_id_project_id_number_key UNIQUE (org_id, project_id, number);

-- Gives a new ticket its project's next number, whatever the statement said. It locks the project's
-- row until the transaction ends, so a project's tickets are numbered one after another, and a
-- transaction that adds several numbers them in the order it adds them.
--
-- It runs as whoever inserts, under row-level security. The role that inserts for the application
-- cannot write the number itself: it has no grant on the column.
CREATE FUNCTION crewboard_number_ticket() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE public.projects AS project
  SET last_ticket_number = coalesce(
    project.last_ticket_number,
    (
      SELECT max(ticket.number)
      FROM public.tickets AS ticket
      WHERE ticket.org_id = project.org_id AND ticket.project_id = project.id
    ),
    0
  ) + 1
  WHERE project.org_id = NEW.org_id AND project.id = NEW.project_id
  RETURNING project.last_ticket_number INTO NEW.number;
  RETURN NEW;
END
$$;

CREATE TRIGGER tickets_number
  BEFORE INSERT ON tickets
  FOR EACH ROW
  EXECUTE FUNCTION crewboard_number_ticket();
