-- Project keys, and the consistency token a write returns (P1-08).

-- A project's short code, unique in its organization, such as CREW. The domain parses it with the
-- same pattern. NOT NULL with no default is safe only because nothing has written projects yet:
-- if a row existed, this would fail rather than invent a key for it.
ALTER TABLE projects
  ADD COLUMN key text NOT NULL CHECK (key ~ '^[A-Z][A-Z0-9]{1,9}$');
ALTER TABLE projects ADD CONSTRAINT projects_org_id_key_key UNIQUE (org_id, key);

-- Writes that append an event answer with its seq in Crewboard-Event-Seq, and a replay must
-- answer the same, so the header joins the allowlist (ADR 0018). The new check only widens the
-- old one, so every stored row still passes it; idempotency records live for a day, so the
-- table it validates is small.
ALTER TABLE idempotency_records DROP CONSTRAINT idempotency_records_response_headers_check;
ALTER TABLE idempotency_records ADD CONSTRAINT idempotency_records_response_headers_check CHECK (
  jsonb_typeof(response_headers) = 'object'
  AND response_headers - ARRAY['location', 'crewboard-event-seq'] = '{}'::jsonb
);
