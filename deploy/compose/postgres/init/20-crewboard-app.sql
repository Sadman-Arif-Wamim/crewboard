-- Runs once, when the Postgres data volume is first created.
-- The role the crewboard server connects as. Row-level security applies to it: it is not a
-- superuser, cannot bypass RLS and owns nothing. Its grants come from the migrations, which run
-- as the superuser (`pnpm --filter @crewboard/db migrate`).
-- The password comes from the APP_DB_PASSWORD environment variable, never from this file.

\getenv app_password APP_DB_PASSWORD
CREATE ROLE crewboard_app LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
