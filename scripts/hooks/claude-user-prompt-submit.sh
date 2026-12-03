#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PAYLOAD="$(cat)"
# Mark the pane active before Claude begins thinking or dispatching tools. The runtime consults
# this lease at its final wake-injection boundary, including when tool output is quiet.
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../claude-turn-activity.mjs" --mode prompt || true
# Best-effort: a failure here must never block the operator's prompt.
printf '%s' "$PAYLOAD" | node "$SCRIPT_DIR/../checkin-role-sync.mjs" --agent claude || true
