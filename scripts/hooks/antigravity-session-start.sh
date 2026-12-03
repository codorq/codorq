#!/usr/bin/env bash
set -euo pipefail
HOOK_PAYLOAD="$(cat 2>/dev/null || true)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node "$SCRIPT_DIR/../session-channel-presence.mjs" --agent antigravity --mode start --watch-pid "$PPID" <<< "$HOOK_PAYLOAD" || true
node "$SCRIPT_DIR/../channel-inbox-check.mjs" --agent antigravity --max 8 || true
if [ -n "${TMUX:-}" ] || command -v wezterm >/dev/null 2>&1; then
  ( cd "$SCRIPT_DIR/../.." && npm run --silent agent:title -- --family antigravity ) >/dev/null 2>&1 || true
fi
exec node "$SCRIPT_DIR/../session-start-summary.mjs" --agent antigravity <<< "$HOOK_PAYLOAD"
