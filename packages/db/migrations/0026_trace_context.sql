-- One trace from a request to the work it starts (ADR 0039). An event's outbox row and a stage
-- job keep the W3C traceparent of the span that wrote them, so the outbox dispatcher and the
-- runner continue that trace. The event and its hash chain are unchanged.
--
-- Expand-only: two nullable columns. The previous release never writes them, so what it wrote
-- starts a new trace.

ALTER TABLE outbox
  ADD COLUMN traceparent text CHECK (traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');

ALTER TABLE stage_jobs
  ADD COLUMN traceparent text CHECK (traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');

-- crewboard_app already inserts into outbox; stage_jobs grants its columns one by one.
GRANT INSERT (traceparent) ON stage_jobs TO crewboard_app;
