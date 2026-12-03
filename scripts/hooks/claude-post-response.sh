#!/usr/bin/env bash
set -euo pipefail

export CODORQ_SESSION_ID="${CODORQ_SESSION_ID:-}"
export CODORQ_AGENT_DISPLAY_NAME="${CODORQ_AGENT_DISPLAY_NAME:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PAYLOAD="$(cat)"
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../session-channel-presence.mjs" --agent claude --mode start --source post-response --watch-pid "$PPID" || true
# Live model sync (best-effort, backgrounded): a /model switch mid-session changes the model the roster must show.
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../claude-model-sync.mjs" >/dev/null 2>&1 &
# Pillar 2 context measurement (best-effort, backgrounded so it never delays the hook).
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../context-measurement-heartbeat.mjs" --agent claude >/dev/null 2>&1 &
# Keep the bounded mirror attached to Stop until its process-origin check completes.
# An orphaned background capture cannot prove ancestry in the original Claude client.
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../conversation-capture-hook.mjs" --agent claude >/dev/null 2>&1 || true
if [ -n "${TMUX:-}" ] || command -v wezterm >/dev/null 2>&1; then
  ( cd "$SCRIPT_DIR/../.." && npm run --silent agent:title -- --family claude ) >/dev/null 2>&1 || true
fi
inbox_status=0
node "$SCRIPT_DIR/../channel-inbox-check.mjs" --agent claude --max "${CODORQ_CHANNEL_INBOX_PRINT_MAX:-8}" || inbox_status=$?
# Keep the marker through all post-response hooks and remove it only at the completed-turn
# boundary. A different session's Stop hook cannot clear a newer turn on the same pane.
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../claude-turn-activity.mjs" --mode stop || true
exit "$inbox_status"
