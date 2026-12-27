-- A project's last merge, for 0036's function: the WHERE columns, then the ORDER BY columns.
CREATE INDEX CONCURRENTLY ticket_merges_last_merged_idx
  ON ticket_merges (org_id, project_id, decided_at, run_id) WHERE outcome = 'merged';
