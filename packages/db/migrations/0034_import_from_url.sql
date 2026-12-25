-- Importing a public repository from its https address (ADR 0053), beside uploading a bundle.
--
-- Expand-only: a nullable column, and two checks that allow more than before. The previous release
-- cannot read an import from a URL, so set CREWBOARD_IMPORT_ALLOWED_HOSTS, which is empty by default
-- and turns these imports on, only once every server and worker runs this release.

ALTER TABLE project_imports DROP CONSTRAINT project_imports_source_check;
ALTER TABLE project_imports DROP CONSTRAINT project_imports_phase_check;
ALTER TABLE project_imports
  ADD CONSTRAINT project_imports_source_check CHECK (source IN ('bundle', 'url')),
  ADD CONSTRAINT project_imports_phase_check
    CHECK (phase IN ('queued', 'fetching', 'unpacking', 'checking', 'finishing')),
  ADD COLUMN url text,
  ADD CONSTRAINT project_imports_url_with_source CHECK ((source = 'url') = (url IS NOT NULL)),
  -- The application refuses these before it stores anything. This keeps a password or a token out
  -- of the table even if it has a bug: no username, port, query or fragment fits.
  ADD CONSTRAINT project_imports_url_plain
    CHECK (url ~ '^https://[a-z0-9.-]+/[^?#[:space:]]+$' AND length(url) <= 2000);

COMMENT ON COLUMN project_imports.bytes IS
  'The size of the uploaded bundle, or how much of a repository has been fetched so far.';

-- How much has arrived changes while a repository is fetched. Where it comes from never does.
GRANT UPDATE (bytes) ON project_imports TO crewboard_app;
