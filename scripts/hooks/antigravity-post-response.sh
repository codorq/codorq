#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PAYLOAD="$(cat)"
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../session-channel-presence.mjs" --agent antigravity --mode start --watch-pid "$PPID" || true
# Pillar 2 context measurement (best-effort, backgrounded so it never delays the hook).
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../context-measurement-heartbeat.mjs" --agent antigravity >/dev/null 2>&1 &
# Conversation mirror (best-effort, backgrounded so it never delays the hook).
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../conversation-capture-hook.mjs" --agent antigravity >/dev/null 2>&1 &
if [ -n "${TMUX:-}" ] || command -v wezterm >/dev/null 2>&1; then
  ( cd "$SCRIPT_DIR/../.." && npm run --silent agent:title -- --family antigravity ) >/dev/null 2>&1 || true
fi
exec node "$SCRIPT_DIR/../channel-inbox-check.mjs" --agent antigravity --max "${CODORQ_CHANNEL_INBOX_PRINT_MAX:-8}"
