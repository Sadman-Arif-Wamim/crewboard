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
# git as packages/git runs it: nothing of the host's environment or configuration, no hooks, no
# signing, no file system monitor and no automatic maintenance, whatever a repository's own
# configuration says. `env` runs the real git, not this function.
isolated_git='git() {
  env -i PATH="$PATH" LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_TERMINAL_PROMPT=0 GIT_ATTR_NOSYSTEM=1 \
    git -c core.hooksPath=/dev/null -c commit.gpgSign=false -c tag.gpgSign=false \
    -c core.fsmonitor=false -c maintenance.auto=false -c gc.auto=0 \
    -c maintenance.autoDetach=false -c gc.autoDetach=false "$@"
}'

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
for item in "$source_folder"/repositories/*/*.bundle "$source_folder"/repositories/*/*.empty; do
  [ -e "$item" ] || continue
  case "$item" in
    *.bundle) kind=bundle; project=$(basename "$item" .bundle) ;;
    *) kind=empty; project=$(basename "$item" .empty) ;;
  esac
  org=$(basename "$(dirname "$item")")
  case "$org$project" in
    *[!0-9a-f-]*) echo "Unexpected repository name: $org/$project" >&2; exit 1 ;;
  esac
  path="$repos/$org/$project.git"
  # Built beside its final place and moved in whole, so a repository is there complete or not at all.
  # The init options are the worker's own (ADR 0025). The bundle is verified inside the repository
  # it is fetched into, then every ref is fetched; a repository with no commits is only created.
  in_repositories "$isolated_git
    set -eu
    test ! -e '$path'
    mkdir -p '$repos/$org'
    rm -rf '$path.restoring'
    git init --bare --quiet --template= --initial-branch=main '$path.restoring'
    if [ '$kind' = bundle ]; then
      cat > /tmp/restore.bundle
      git --git-dir='$path.restoring' bundle verify /tmp/restore.bundle > /dev/null
      git --git-dir='$path.restoring' fetch --quiet --update-head-ok /tmp/restore.bundle '+refs/*:refs/*'
    fi
    mv '$path.restoring' '$path'
  " < "$item"
  count=$((count + 1))
done

echo "Restored $count repositories."
