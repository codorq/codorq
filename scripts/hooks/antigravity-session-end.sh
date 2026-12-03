#!/usr/bin/env bash
set -euo pipefail

# The hook payload on stdin carries session_id, which end-mode cleanup needs to
# locate its presence state. Buffer it once so both children can consume it
# (session-end-capture would otherwise drain stdin before end-mode runs).
if [ -z "${CODORQ_SESSION_END_DEADLINE_EPOCH_MS:-}" ]; then
  CODORQ_SESSION_END_DEADLINE_EPOCH_MS="$(( $(date +%s) * 1000 + 8000 ))"
fi
export CODORQ_SESSION_END_DEADLINE_EPOCH_MS

HOOK_PAYLOAD="$(cat 2>/dev/null || true)"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node "$SCRIPT_DIR/../session-channel-presence.mjs" --agent antigravity --mode closing <<< "$HOOK_PAYLOAD" || true
node "$SCRIPT_DIR/../session-end-capture.mjs" --agent antigravity --maintenance <<< "$HOOK_PAYLOAD" || true
export CODORQ_SKIP_SESSION_END_CAPTURE=1
exec node "$SCRIPT_DIR/../session-channel-presence.mjs" --agent antigravity --mode end <<< "$HOOK_PAYLOAD"
