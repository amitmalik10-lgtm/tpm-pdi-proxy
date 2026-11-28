#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export PDI_CRED_KEY_FILE="${PDI_CRED_KEY_FILE:-/workspace/.secrets/pdi-cred-key}"
export PORT="${PORT:-8787}"
export HOST="${HOST:-127.0.0.1}"
exec node server.mjs
