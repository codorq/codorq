#!/usr/bin/env bash
set -euo pipefail

export CODORQ_SESSION_ID="${CODORQ_SESSION_ID:-}"
export CODORQ_AGENT_DISPLAY_NAME="${CODORQ_AGENT_DISPLAY_NAME:-}"

# One absolute deadline for the whole hook, set here because the path spans two node processes: a
# per-process budget would let the second start a fresh clock and overrun the total exactly when the
# first was slow. Claude Code cancels a SessionEnd hook that outlives its timeout, and a cancelled
# hook reports a failure without saying which step was slow (task 8231cc5b).
if [ -z "${CODORQ_SESSION_END_DEADLINE_EPOCH_MS:-}" ]; then
  CODORQ_SESSION_END_DEADLINE_EPOCH_MS="$(( $(date +%s) * 1000 + 8000 ))"
fi
export CODORQ_SESSION_END_DEADLINE_EPOCH_MS

# The hook payload on stdin carries session_id, which end-mode cleanup needs to
# locate its presence state. Buffer it once so both children can consume it.
HOOK_PAYLOAD="$(cat 2>/dev/null || true)"

# `/clear` ends the current conversation session but keeps the Claude process and pane alive. Leave
# its Codorq identity and channel-state in place so the following SessionStart(source=clear) can
# rotate the session on the same live pane. Treating this as process exit unregisters the owner
# before the clear-aware registration can preserve it, minting a replacement identity instead.
SESSION_END_REASON="$(node -e 'let input = ""; process.stdin.on("data", (chunk) => { input += chunk }); process.stdin.on("end", () => { try { const reason = JSON.parse(input).reason; if (typeof reason === "string") process.stdout.write(reason) } catch {} })' <<< "$HOOK_PAYLOAD")"
if [ "$SESSION_END_REASON" = "clear" ]; then
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Retire the active-turn marker before the runtime removes this pane's identity.
printf '%s' "$HOOK_PAYLOAD" | node "$SCRIPT_DIR/../claude-turn-activity.mjs" --mode session-end || true
# Retire the runtime identity first. Capture can be slow, and while it runs the
# scheduler must already see this pane as non-dispatchable.
node "$SCRIPT_DIR/../session-channel-presence.mjs" --agent claude --mode closing <<< "$HOOK_PAYLOAD" || true
node "$SCRIPT_DIR/../session-end-capture.mjs" --agent claude --maintenance <<< "$HOOK_PAYLOAD" || true
export CODORQ_SKIP_SESSION_END_CAPTURE=1
exec node "$SCRIPT_DIR/../session-channel-presence.mjs" --agent claude --mode end <<< "$HOOK_PAYLOAD"
