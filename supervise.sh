#!/bin/bash
# Keep the box-side PDI worker running. It polls the Render proxy over
# outbound HTTPS and runs Playwright locally. This only works while the box
# is up; inbound access to the box is not required.
set -u
cd "$(dirname "$0")"
TOKEN_FILE="${WORKER_TOKEN_FILE:-/workspace/.secrets/pdi-worker-token}"
export PROXY_URL="${PROXY_URL:-https://tpm-pdi-proxy.onrender.com}"
export DISPLAY="${DISPLAY:-:12}"
if [ -z "${WORKER_TOKEN:-}" ] && [ -f "$TOKEN_FILE" ]; then
  WORKER_TOKEN="$(cat "$TOKEN_FILE")"
  export WORKER_TOKEN
fi
if [ -z "${WORKER_TOKEN:-}" ]; then
  echo "WORKER_TOKEN is not set and $TOKEN_FILE is missing." >&2
  exit 1
fi
LOG_DIR="$(pwd)/logs"
mkdir -p "$LOG_DIR"
log() { echo "$(date -Iseconds) $*" >> "$LOG_DIR/supervise.log"; }

log "supervisor starting worker proxy=${PROXY_URL}"
while true; do
  log "starting box worker"
  node bin/box-worker.mjs >> "$LOG_DIR/worker.log" 2>&1 &
  pid=$!
  log "started pid=$pid"
  wait "$pid" || true
  log "pid $pid exited; retry in 3s"
  sleep 3
done
