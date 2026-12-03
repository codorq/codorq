#!/usr/bin/env bash
set -euo pipefail

export CODORQ_SESSION_ID="${CODORQ_SESSION_ID:-}"
export CODORQ_AGENT_DISPLAY_NAME="${CODORQ_AGENT_DISPLAY_NAME:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export CODORQ_CHANNEL_INBOX_SILENT="${CODORQ_CHANNEL_INBOX_SILENT:-true}"
export CODORQ_PRECOMPACT_DEBOUNCE_MS="${CODORQ_PRECOMPACT_DEBOUNCE_MS:-15000}"
export CODORQ_PRECOMPACT_TIMEOUT_MS="${CODORQ_PRECOMPACT_TIMEOUT_MS:-4000}"

TIMEOUT_SEC=$(( (CODORQ_PRECOMPACT_TIMEOUT_MS + 999) / 1000 ))
CHANNEL_TIMEOUT_SEC=1

perl -e 'alarm shift; exec @ARGV' "$CHANNEL_TIMEOUT_SEC" node "$SCRIPT_DIR/../channel-inbox-check.mjs" --agent claude --max 0 --maintenance --silent < /dev/null || true
exec perl -e 'alarm shift; exec @ARGV' "$TIMEOUT_SEC" node "$SCRIPT_DIR/../precompact-flush.mjs" --agent claude --maintenance < /dev/null
