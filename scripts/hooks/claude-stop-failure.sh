#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A turn that ends in an API error fires StopFailure instead of Stop, so the Stop hook never retires
# its active-turn marker (task cd44eb68). Retire it here with the same session-matched cleanup.
cat | node "$SCRIPT_DIR/../claude-turn-activity.mjs" --mode stop || true
