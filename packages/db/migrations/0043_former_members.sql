-- The people who left an organization, or were removed from it (ADR 0059). Its history goes on naming
-- them, and row-level security shows an organization no membership that is gone.
--
-- `display_name` is a copy of the name they had then. The organization sees nothing newer of someone
-- who is no longer in it, and erasing a person here rewrites no event.
CREATE TABLE former_members (
  org_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid NOT NULL REFERENCES users (id),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  left_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

ALTER TABLE former_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE former_members FORCE ROW LEVEL SECURITY;
CREATE POLICY former_members_isolation ON former_members
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: an entry is added when someone leaves and removed when they join again.
GRANT SELECT, INSERT, DELETE ON former_members TO crewboard_app;

-- Whoever joins again is a member and nothing else, whichever way they join and whichever release
-- adds them. It runs as whoever inserts, under row-level security.
CREATE FUNCTION crewboard_forget_former_member() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM public.former_members AS former
  WHERE former.org_id = NEW.org_id AND former.user_id = NEW.user_id;
  RETURN NULL;
END
$$;

CREATE TRIGGER memberships_forget_former_member
  AFTER INSERT ON memberships
  FOR EACH ROW EXECUTE FUNCTION crewboard_forget_former_member();
