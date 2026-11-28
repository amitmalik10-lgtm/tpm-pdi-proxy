#!/bin/bash
# Keep the local PDI/Grok proxy listening on 127.0.0.1:8787.
# A public tunnel is NOT assumed; this only restarts the Node process.
set -u
cd "$(dirname "$0")"
export PDI_CRED_KEY_FILE="${PDI_CRED_KEY_FILE:-/workspace/.secrets/pdi-cred-key}"
export PORT="${PORT:-8787}"
LOG_DIR="$(pwd)/logs"
mkdir -p "$LOG_DIR"
log() { echo "$(date -Iseconds) $*" >> "$LOG_DIR/supervise.log"; }

port_up() { curl -sS --max-time 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; }

log "supervisor starting"
while true; do
  if port_up; then
    sleep 15
    continue
  fi
  log "proxy down; starting"
  ./start.sh >> "$LOG_DIR/proxy.log" 2>&1 &
  pid=$!
  log "started pid=$pid"
  # wait until it dies, then loop to restart
  wait "$pid" || true
  log "pid $pid exited; retry in 3s"
  sleep 3
done
