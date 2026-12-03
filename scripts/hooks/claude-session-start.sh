#!/usr/bin/env bash
set -euo pipefail

export CODORQ_SESSION_ID="${CODORQ_SESSION_ID:-}"
export CODORQ_AGENT_DISPLAY_NAME="${CODORQ_AGENT_DISPLAY_NAME:-}"

# SessionStart supplies one JSON document on stdin. Both presence registration and the summary
# need its session_id: the summary uses it to mint the proof that atomically binds the first
# workspace_my_work call. Buffer once so the first child cannot consume it from the second.
HOOK_PAYLOAD="$(cat 2>/dev/null || true)"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
printf '%s' "$HOOK_PAYLOAD" | node "$SCRIPT_DIR/../claude-turn-activity.mjs" --mode session-start || true
# Hook stderr never reaches the agent, so pass a registration refusal on to the summary.
{ PRESENCE_STDERR="$(node "$SCRIPT_DIR/../session-channel-presence.mjs" --agent claude --mode start --watch-pid "$PPID" <<< "$HOOK_PAYLOAD" 2>&1 1>&3)" || true; } 3>&1
if [ -n "${PRESENCE_STDERR:-}" ]; then printf '%s\n' "$PRESENCE_STDERR" >&2; fi
export CODORQ_SESSION_START_REGISTRATION_ERROR="${PRESENCE_STDERR:-}"
node "$SCRIPT_DIR/../channel-inbox-check.mjs" --agent claude --max 8 || true
if [ -n "${TMUX:-}" ] || command -v wezterm >/dev/null 2>&1; then
  ( cd "$SCRIPT_DIR/../.." && npm run --silent agent:title -- --family claude ) >/dev/null 2>&1 || true
fi
exec node "$SCRIPT_DIR/../session-start-summary.mjs" --agent claude <<< "$HOOK_PAYLOAD"
