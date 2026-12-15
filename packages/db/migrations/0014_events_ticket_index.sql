-- A ticket's history (P1-15): WHERE org_id = $1 AND payload ? 'ticket_id' AND
-- payload->>'ticket_id' = $2 [AND seq < $3] ORDER BY seq DESC LIMIT n is one backward range of
-- this index (ADR 0024). The key is the STORED payload's snake_case ticket_id (the event
-- catalogue), so upcasters must keep that key. Partial, so events about no ticket stay out of it.
-- A plain CREATE INDEX: the runner applies each migration in a transaction, where CONCURRENTLY
-- cannot run, and phase 1 has no production data. Runner support for CONCURRENTLY is a follow-up.
CREATE INDEX events_org_id_ticket_id_seq_idx ON events (org_id, (payload->>'ticket_id'), seq)
  WHERE payload ? 'ticket_id';
