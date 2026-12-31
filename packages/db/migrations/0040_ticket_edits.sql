-- What a person can write and change on a draft (ADR 0058): acceptance criteria, and a revision that
-- tells two people who edit at once apart.
--
-- Expand-only: both columns have defaults, so tickets that exist, and those the previous release adds,
-- are valid. Adding them rewrites no row.
ALTER TABLE tickets
  ADD COLUMN acceptance_criteria text[] NOT NULL DEFAULT '{}',
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1);

-- The domain checks each criterion. This holds the list to its size whoever writes it: at most 10,
-- none missing, and no more text than 10 of the longest.
ALTER TABLE tickets
  ADD CONSTRAINT tickets_acceptance_criteria_check CHECK (
    cardinality(acceptance_criteria) <= 10
    AND array_position(acceptance_criteria, NULL) IS NULL
    AND char_length(array_to_string(acceptance_criteria, '')) <= 2000
  );

GRANT INSERT (acceptance_criteria) ON tickets TO crewboard_app;
GRANT UPDATE (title, description, lane, acceptance_criteria, revision) ON tickets TO crewboard_app;

-- Agents work from a ticket's text from the moment it is Ready, so only a draft's can change. It holds
-- for every role, the table's owner included, as the status trigger of 0021 does.
CREATE FUNCTION crewboard_check_ticket_text_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'only a draft can be edited, and ticket % is %', OLD.id, OLD.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'tickets_text_change';
END
$$;

CREATE TRIGGER tickets_text_change
  BEFORE UPDATE ON tickets
  FOR EACH ROW
  WHEN (
    (OLD.status <> 'Draft' OR NEW.status <> 'Draft')
    AND (OLD.title, OLD.description, OLD.lane, OLD.acceptance_criteria)
      IS DISTINCT FROM (NEW.title, NEW.description, NEW.lane, NEW.acceptance_criteria)
  )
  EXECUTE FUNCTION crewboard_check_ticket_text_change();
