#!/bin/sh
# Brings Temporal's databases to the schema version this image ships. Safe to run on every
# start: setup-schema skips a database that is already versioned, and update-schema applies only
# missing versions. The databases themselves are created once by postgres/init/10-temporal.sql.
# temporal-sql-tool reads the password from SQL_PASSWORD, so it never appears in a command line.
set -eu

: "${POSTGRES_HOST:?POSTGRES_HOST is required}"
: "${POSTGRES_PORT:?POSTGRES_PORT is required}"
: "${TEMPORAL_DB_USER:?TEMPORAL_DB_USER is required}"
: "${SQL_PASSWORD:?SQL_PASSWORD is required}"

schema_dir=/etc/temporal/schema/postgresql/v12

for database in temporal temporal_visibility; do
  case "$database" in
    temporal) versions="$schema_dir/temporal/versioned" ;;
    *) versions="$schema_dir/visibility/versioned" ;;
  esac
  echo "Setting up the schema of $database"
  temporal-sql-tool --plugin postgres12 --ep "$POSTGRES_HOST" -p "$POSTGRES_PORT" \
    -u "$TEMPORAL_DB_USER" --db "$database" setup-schema -v 0.0
  temporal-sql-tool --plugin postgres12 --ep "$POSTGRES_HOST" -p "$POSTGRES_PORT" \
    -u "$TEMPORAL_DB_USER" --db "$database" update-schema -d "$versions"
done

echo 'Temporal schema is up to date'
