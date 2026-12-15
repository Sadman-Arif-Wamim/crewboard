-- Pages of a project's tickets (P1-11), in id order: WHERE org_id = $1 AND project_id = $2
-- [AND id > $3] ORDER BY id LIMIT n is one range of this index (ADR 0024). A plain CREATE INDEX:
-- the runner applies each migration in a transaction, and tickets only arrived in 0011, so the
-- table is small and the write lock is brief.
CREATE INDEX tickets_org_id_project_id_id_idx ON tickets (org_id, project_id, id);
