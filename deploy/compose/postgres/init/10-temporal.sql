-- Runs once, when the Postgres data volume is first created.
-- Temporal keeps its data in its own databases, owned by its own role, on the same server (ADR 0004).
-- The password comes from the TEMPORAL_DB_PASSWORD environment variable, never from this file.

\getenv temporal_password TEMPORAL_DB_PASSWORD
CREATE ROLE temporal LOGIN PASSWORD :'temporal_password';
CREATE DATABASE temporal OWNER temporal;
CREATE DATABASE temporal_visibility OWNER temporal;
