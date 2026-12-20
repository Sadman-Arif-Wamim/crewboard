-- The tickets each approved brief created (approvedTicketsSql): WHERE org_id = $1 AND
-- type = 'plan.approved' AND payload->>'brief_id' = ANY($2). The key is the STORED payload's
-- snake_case brief_id (the event catalogue), so upcasters must keep that key. Partial, so it holds
-- one entry for each approval and no other event.
-- A plain CREATE INDEX, as in 0014: the runner applies each migration in a transaction, where
-- CONCURRENTLY cannot run.
CREATE INDEX events_org_id_plan_approved_brief_id_idx ON events (org_id, (payload->>'brief_id'))
  WHERE type = 'plan.approved';
