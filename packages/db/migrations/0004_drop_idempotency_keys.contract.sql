-- Contract step for 0002_idempotency_records (ADR 0018): idempotency_records replaced
-- idempotency_keys, and no released code reads or writes it any more. Dropping the table also
-- drops its index, its row-level security policy and crewboard_app's grants on it.
-- RESTRICT, the default, is spelled out: anything that still depends on the table fails the
-- migration instead of being dropped with it.
DROP TABLE public.idempotency_keys RESTRICT;
