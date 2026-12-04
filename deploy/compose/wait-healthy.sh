#!/bin/sh
# Waits until every service of the stack is ready: long-running services healthy, and one-shot
# jobs exited with status 0. Fails at once if any container fails, and after a time limit
# otherwise. Run it with the same compose file and project as `docker compose up`, for example
# with COMPOSE_FILE=deploy/compose/compose.yaml.
set -eu

timeout_seconds=${WAIT_TIMEOUT_SECONDS:-300}
deadline=$(($(date +%s) + timeout_seconds))
expected=$(docker compose config --services | wc -l)

while :; do
  status=$(docker compose ps --all --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}')
  # Exit status 0: ready. 1: still starting. 2: something failed.
  set +e
  printf '%s\n' "$status" | awk -F'|' -v expected="$expected" '
    NF == 0 { next }
    { listed++ }
    $2 == "exited" && $4 == 0 { next }
    $2 == "exited" { print "failed: " $1 " exited with status " $4; failed = 1; next }
    $3 == "unhealthy" { print "failed: " $1 " is unhealthy"; failed = 1; next }
    $2 == "running" && $3 == "healthy" { next }
    { pending = 1 }
    END {
      if (failed) exit 2
      if (pending || listed < expected) exit 1
      exit 0
    }'
  result=$?
  set -e

  if [ "$result" -eq 0 ]; then
    echo "All $expected services are ready."
    exit 0
  fi
  if [ "$result" -eq 2 ]; then
    exit 1
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "Services were not ready after ${timeout_seconds}s:" >&2
    printf '%s\n' "$status" >&2
    exit 1
  fi
  sleep 3
done
