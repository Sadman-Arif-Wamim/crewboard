-- What a project's repository starts from (P1-09): the name of a seed shipped in the worker image,
-- or NULL for an empty repository. The domain keeps the list of seeds; the pattern here only
-- keeps the column to names that are safe as folder names, so a new seed needs no migration.
-- Nullable, so rows written before it, and the previous release, which writes none, both fit.
ALTER TABLE projects
  ADD COLUMN seed text CHECK (seed ~ '^[a-z][a-z0-9-]{0,39}$');
