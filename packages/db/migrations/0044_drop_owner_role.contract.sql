-- Members are admin or member (ADR 0041). Sign-up stored `owner` before that, which is read as admin,
-- and nothing has written it since. Those rows become admin, and the constraint refuses the old value
-- (ADR 0059). Events that say `owner` stay as they are.
--
-- The first statement locks memberships until this migration commits, so no row is added between
-- changing the ones there are and checking them.
ALTER TABLE memberships DROP CONSTRAINT memberships_role_check;

DO $$
BEGIN
  -- FORCE ROW LEVEL SECURITY applies to an owner that is neither a superuser nor BYPASSRLS. It would
  -- see no membership, change none, and leave the organizations it missed without an admin.
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'owners must be made admins by a role that bypasses row-level security';
  END IF;
END
$$;

UPDATE memberships SET role = 'admin' WHERE role = 'owner';

ALTER TABLE memberships
  ADD CONSTRAINT memberships_role_check CHECK (role IN ('admin', 'member'));
