#!/usr/bin/env bash
set -euo pipefail
if [[ -z "${HATCH_HOOK_RUNTIME:-}" ]]; then
  printf '%s\n' '需要在个人版 Muse 的事件 hook 运行时执行。' >&2
  exit 2
fi
# 只加载 Muse 为这个 hook 提供的运行时；不会寻找私有接口或修改安全配置。
source "$HATCH_HOOK_RUNTIME"
base="${MUSE_QQ_PROJECT_DIR:-$HOME/muse-qq-bridge}"
result="$(node "$base/src/bridge.mjs" wake 2>/dev/null)" || { silent "qq_gateway_unavailable" '{}'; exit 0; }
if [[ "$result" == wake ]]; then
  wake "pending_qq_messages" '{"channel":"qq_owner_c2c"}'
else
  silent "qq_no_new_batch" '{}'
fi
