#!/usr/bin/env bash
# Restart the gateway, waiting for the old process to fully exit first
# (avoids the lock race where the new instance sees a stale lock).
set -euo pipefail
pkill -f '^node --import ./proxy-agent\.mjs src/bridge\.mjs run' || true
for _ in $(seq 1 30); do
  pgrep -f '^node --import ./proxy-agent\.mjs src/bridge\.mjs run' >/dev/null 2>&1 || break
  sleep 0.5
done
exec "$(dirname "$0")/start-gateway.sh"
