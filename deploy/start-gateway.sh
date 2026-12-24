#!/usr/bin/env bash
# Start the QQ gateway detached if it is not already running. Inherits the
# caller's proxy environment (the Muse hook runtime provides it), so no
# proxy credential is ever written to disk.
set -euo pipefail
base="/home/hatch/workspace/muse-qq-bridge"
state="$HOME/.muse-qq-bridge"
mkdir -p "$state"
chmod 700 "$state"
if pgrep -f '^node --import ./proxy-agent\.mjs src/bridge\.mjs run' >/dev/null 2>&1; then
  # Process exists: verify its heartbeat is fresh, otherwise it is hung.
  status="$(cd "$base" && node src/bridge.mjs status 2>/dev/null || true)"
  if [[ -n "$status" && "$status" != *'not_running_or_stale'* ]]; then
    echo "already_running"
    exit 0
  fi
  echo "gateway hung (stale heartbeat), restarting" >>"$state/gateway.log"
  pkill -f '^node --import ./proxy-agent\.mjs src/bridge\.mjs run' || true
  for _ in $(seq 1 20); do
    pgrep -f '^node --import ./proxy-agent\.mjs src/bridge\.mjs run' >/dev/null 2>&1 || break
    sleep 0.5
  done
  pkill -9 -f '^node --import ./proxy-agent\.mjs src/bridge\.mjs run' || true
  for _ in $(seq 1 20); do
    pgrep -f '^node --import ./proxy-agent\.mjs src/bridge\.mjs run' >/dev/null 2>&1 || break
    sleep 0.5
  done
fi
# No gateway process: any lock present is stale.
rm -f "$state/gateway.lock"
# Bound log growth.
if [[ -f "$state/gateway.log" ]] && [[ $(stat -c%s "$state/gateway.log") -gt 1048576 ]]; then
  (umask 077; tail -n 200 "$state/gateway.log" > "$state/gateway.log.tmp") && mv "$state/gateway.log.tmp" "$state/gateway.log"
fi
node "$base/deploy/patch-sdk.mjs" >>"$state/gateway.log" 2>&1 || true
cd "$base"
umask 077
setsid nohup node --import ./proxy-agent.mjs src/bridge.mjs run >>"$state/gateway.log" 2>&1 </dev/null &
echo "started"
