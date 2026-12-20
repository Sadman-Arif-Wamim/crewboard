#!/bin/sh
# Restores a backup made by backup.sh into a fresh stack: Postgres must be running with an empty
# crewboard database (a new data volume), and the repositories volume must be empty.
#
#   docker compose -f deploy/compose/compose.yaml up -d --wait postgres
#   sh deploy/compose/restore.sh <backup folder>
#   docker compose -f deploy/compose/compose.yaml up -d
#
# If the database restored but a repository did not, restore the repositories alone:
#   sh deploy/compose/restore.sh --repositories-only <backup folder>
set -eu

here=$(cd "$(dirname "$0")" && pwd)
repositories_only=no
if [ "${1:-}" = '--repositories-only' ]; then
  repositories_only=yes
  shift
fi
source_folder=${1:-}
if [ -z "$source_folder" ] || [ "$#" -ne 1 ] || [ ! -f "$source_folder/database.dump" ]; then
  echo 'Usage: sh restore.sh [--repositories-only] <backup folder made by backup.sh>' >&2
  exit 2
fi

compose() {
  docker compose -f "$here/compose.yaml" "$@"
}
in_repositories() {
  compose run --rm --no-deps -T --entrypoint sh worker -c "$@"
}
repos=/var/lib/crewboard/repos

if [ "$repositories_only" = no ]; then
  tables=$(compose exec -T postgres sh -c \
    'psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --no-password --tuples-only --no-align \
       --command "SELECT count(*) FROM pg_tables WHERE schemaname = '"'"'public'"'"'"')
  if [ "$tables" != 0 ]; then
    echo 'The crewboard database is not empty. Restore into a fresh stack: a new Postgres data volume.' >&2
    exit 1
  fi
  # One transaction: the database is restored whole or not at all.
  compose exec -T postgres sh -c \
    'pg_restore --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --no-password --exit-on-error --single-transaction' \
    < "$source_folder/database.dump"
  echo 'Restored the database.'
fi

count=0
for bundle in "$source_folder"/repositories/*/*.bundle; do
  [ -e "$bundle" ] || continue
  project=$(basename "$bundle" .bundle)
  org=$(basename "$(dirname "$bundle")")
  case "$org$project" in
    *[!0-9a-f-]*) echo "Unexpected repository name: $org/$project" >&2; exit 1 ;;
  esac
  path="$repos/$org/$project.git"
  # Built beside its final place and moved in whole, so a repository is there complete or not at all.
  # The init options are the worker's own (ADR 0025).
  in_repositories "
    set -eu
    test ! -e '$path'
    cat > /tmp/restore.bundle
    git bundle verify /tmp/restore.bundle > /dev/null
    mkdir -p '$repos/$org'
    rm -rf '$path.restoring'
    git init --bare --quiet --template= --initial-branch=main '$path.restoring'
    git --git-dir='$path.restoring' fetch --quiet --update-head-ok /tmp/restore.bundle '+refs/*:refs/*'
    mv '$path.restoring' '$path'
  " < "$bundle"
  count=$((count + 1))
done

echo "Restored $count repositories."
