-- What each project's main holds, in short (ADR 0055): one row per project, replaced as main moves.
-- It is made from the repository and can be made again, so nothing here is history.
--
-- Expand-only: a new table and a function, which the previous release does not use.

CREATE TABLE project_summaries (
  project_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  -- The commit of main that it describes.
  commit text NOT NULL CHECK (commit ~ '^[0-9a-f]{40}$'),
  -- The version of the summary's shape. A release that raises it makes every summary again.
  format integer NOT NULL CHECK (format >= 1),
  -- It holds names and text from the repository: untrusted. At most 16 KiB as the worker writes it;
  -- the limit here leaves room for the spaces that Postgres adds.
  summary jsonb NOT NULL CHECK (octet_length(summary::text) <= 65536),
  made_at timestamptz NOT NULL,
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id)
);

ALTER TABLE project_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY project_summaries_isolation ON project_summaries
  USING (org_id = crewboard_current_org_id())
  WITH CHECK (org_id = crewboard_current_org_id());

-- Least privilege: a summary never moves to another project, and none is deleted.
GRANT SELECT, INSERT ON project_summaries TO crewboard_app;
GRANT UPDATE (commit, format, summary, made_at) ON project_summaries TO crewboard_app;

-- One page of the projects whose summary is missing, in an older format, or of another commit than
-- the last one merged. The worker makes those again each hour, in case an event's own try failed. It
-- crosses organizations, as 0028's function does, and tells IDs only.
CREATE FUNCTION public.crewboard_stale_project_summaries(
  current_format integer,
  after_project_id uuid,
  max_rows integer
) RETURNS TABLE (org_id uuid, project_id uuid)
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
    RAISE EXCEPTION 'public.crewboard_stale_project_summaries must be owned by a role that bypasses row-level security';
  END IF;
  IF current_format IS NULL OR max_rows IS NULL OR max_rows < 1 OR max_rows > 1000 THEN
    RAISE EXCEPTION 'expected a format and a page size from 1 to 1000';
  END IF;

  RETURN QUERY
  SELECT repository.org_id, repository.project_id
  FROM public.project_repositories AS repository
  LEFT JOIN public.project_summaries AS made ON made.project_id = repository.project_id
  WHERE (after_project_id IS NULL OR repository.project_id > after_project_id)
    AND (
      made.project_id IS NULL
      OR made.format < current_format
      -- One in a newer format is left to the newer release that made it.
      OR (made.format = current_format AND made.commit <> coalesce(
        (
          SELECT merge.merge_commit
          FROM public.ticket_merges AS merge
          WHERE merge.org_id = repository.org_id
            AND merge.project_id = repository.project_id
            AND merge.outcome = 'merged'
          ORDER BY merge.decided_at DESC, merge.run_id DESC
          LIMIT 1
        ),
        repository.initial_commit
      ))
    )
  ORDER BY repository.project_id
  LIMIT max_rows;
END
$$;

-- Functions are executable by PUBLIC by default; only the worker's role may run this one.
REVOKE EXECUTE ON FUNCTION public.crewboard_stale_project_summaries(integer, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crewboard_stale_project_summaries(integer, uuid, integer) TO crewboard_worker;
