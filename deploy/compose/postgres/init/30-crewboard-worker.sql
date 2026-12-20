-- Runs once, when the Postgres data volume is first created.
-- The role the crewboard worker connects as. Like crewboard_app it is no superuser, cannot bypass
-- RLS and owns nothing. Migration 0028 makes it a member of crewboard_app, so it has the same
-- privileges, and lets it, and nothing else, run the function that deletes old run progress
-- (ADR 0042). The server never connects as it.
-- The password comes from the WORKER_DB_PASSWORD environment variable, never from this file.

\getenv worker_password WORKER_DB_PASSWORD
CREATE ROLE crewboard_worker LOGIN PASSWORD :'worker_password'
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

-- Role memberships belong to the server, not to one database, so a dump does not carry them. A
-- fresh stack gets this one here, before a backup is restored into it; migration 0028 makes the
-- same grant for a database that already exists.
GRANT crewboard_app TO crewboard_worker WITH INHERIT TRUE;
