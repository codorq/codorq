#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node "$SCRIPT_DIR/../channel-inbox-check.mjs" --agent antigravity --max 8 --maintenance || true
exec node "$SCRIPT_DIR/../precompact-flush.mjs" --agent antigravity --maintenance
