#!/bin/sh
# Creates the Temporal namespace if it does not exist yet. The server accepts connections a
# little before it can serve namespace calls, so this retries for a bounded time.
set -eu

: "${TEMPORAL_ADDRESS:?TEMPORAL_ADDRESS is required}"
: "${TEMPORAL_NAMESPACE:?TEMPORAL_NAMESPACE is required}"

attempts=30
attempt=1
while :; do
  if temporal operator namespace describe --namespace "$TEMPORAL_NAMESPACE" >/dev/null 2>&1; then
    echo "Namespace $TEMPORAL_NAMESPACE exists"
    exit 0
  fi
  if temporal operator namespace create --namespace "$TEMPORAL_NAMESPACE"; then
    echo "Namespace $TEMPORAL_NAMESPACE created"
    exit 0
  fi
  if [ "$attempt" -ge "$attempts" ]; then
    echo "Could not create namespace $TEMPORAL_NAMESPACE after $attempts attempts" >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  sleep 2
done
