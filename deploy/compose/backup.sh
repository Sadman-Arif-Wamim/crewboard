#!/bin/sh
# Backs up crewboard into a new folder: the Postgres database first, then every project's git
# repository as a bundle (one with no commits as an empty marker), so each commit the database names is in the backup. Run it from anywhere
# with the stack's Postgres running; the worker need not be.
#
#   sh deploy/compose/backup.sh <new folder>
#
# The folder holds database.dump and repositories/<org_id>/<project_id>.bundle, or .empty. It is readable only
# by you: it holds everything crewboard knows. Temporal's databases and the capability key are
# not in it; see docs/backup-and-restore.md. COMPOSE_PROJECT_NAME picks another stack.
set -eu
umask 077

here=$(cd "$(dirname "$0")" && pwd)
destination=${1:-}
if [ -z "$destination" ] || [ "$#" -ne 1 ]; then
  echo 'Usage: sh backup.sh <new folder>' >&2
  exit 2
fi
if [ -e "$destination" ]; then
  echo "$destination already exists. Choose a folder that does not." >&2
  exit 1
fi

compose() {
  docker compose -f "$here/compose.yaml" "$@"
}
# Runs a command in the worker's image with the repositories volume, whether or not the worker runs.
# Its stdin is closed: the loop below reads the list of repositories from stdin, which it must not eat.
in_repositories() {
  compose run --rm --no-deps -T --entrypoint sh worker -c "$@" < /dev/null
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
mkdir -p "$destination/repositories"

# The database first: a repository bundled later can only hold more than the database names.
compose exec -T postgres sh -c \
  'pg_dump --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --format=custom --no-password' \
  > "$destination/database.dump.partial"
mv "$destination/database.dump.partial" "$destination/database.dump"

list=$(in_repositories "find $repos -mindepth 2 -maxdepth 2 -type d -name '*.git'")
count=0
while IFS= read -r path; do
  [ -n "$path" ] || continue
  # Only <org_id>/<project_id>.git, built from UUIDs: nothing else becomes a file name here.
  case "$path" in
    "$repos"/*/*.git) ;;
    *) echo "Unexpected repository path: $path" >&2; exit 1 ;;
  esac
  relative=${path#"$repos"/}
  org=${relative%%/*}
  project=${relative#*/}
  project=${project%.git}
  case "$org$project" in
    *[!0-9a-f-]*) echo "Unexpected repository name: $relative" >&2; exit 1 ;;
  esac
  mkdir -p "$destination/repositories/$org"
  refs=$(in_repositories "$isolated_git
git --git-dir='$path' for-each-ref --count=1")
  if [ -z "$refs" ]; then
    # A repository with no commits: git refuses to bundle it, so it is recorded as a marker and
    # restored empty.
    : > "$destination/repositories/$org/$project.empty"
  else
    in_repositories "$isolated_git
git --git-dir='$path' bundle create - --all" \
      > "$destination/repositories/$org/$project.bundle.partial"
    mv "$destination/repositories/$org/$project.bundle.partial" \
      "$destination/repositories/$org/$project.bundle"
  fi
  count=$((count + 1))
done <<LIST
$list
LIST

echo "Backed up the database and $count repositories to $destination"
