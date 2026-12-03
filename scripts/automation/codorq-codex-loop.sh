#!/bin/zsh

set -euo pipefail

MODE=""
WORKSPACE_ID=""
NAMESPACE="work"
PROJECT_ROOT=""
MODEL=""
PROFILE=""
PROMPT_FILE=""
LOCK_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --workspace)
      WORKSPACE_ID="${2:-}"
      shift 2
      ;;
    --namespace)
      NAMESPACE="${2:-}"
      shift 2
      ;;
    --project-root)
      PROJECT_ROOT="${2:-}"
      shift 2
      ;;
    --model)
      MODEL="${2:-}"
      shift 2
      ;;
    --profile)
      PROFILE="${2:-}"
      shift 2
      ;;
    --prompt-file)
      PROMPT_FILE="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$MODE" || -z "$WORKSPACE_ID" || -z "$PROJECT_ROOT" ]]; then
  echo "Usage: $0 --mode <lead|worker> --workspace <workspace-id> --project-root <path> [--namespace <ns>] [--model <name>] [--profile <name>] [--prompt-file <path>]" >&2
  exit 1
fi

if [[ "$MODE" != "lead" && "$MODE" != "worker" ]]; then
  echo "--mode must be 'lead' or 'worker'" >&2
  exit 1
fi

if [[ ! -d "$PROJECT_ROOT" ]]; then
  echo "Project root not found: $PROJECT_ROOT" >&2
  exit 1
fi

if [[ -f "$HOME/.zshrc" ]]; then
  source "$HOME/.zshrc"
fi

sanitize_id() {
  echo "$1" | tr '/:[:space:]' '-' | tr -cd '[:alnum:]_.-'
}

acquire_lock() {
  local base_dir="${CODORQ_HOME:-$HOME/.codorq}/automation-locks"
  local safe_workspace
  safe_workspace="$(sanitize_id "$WORKSPACE_ID")"
  LOCK_DIR="${base_dir}/codex-${MODE}-${safe_workspace}.lock"

  mkdir -p "$base_dir"

  if mkdir "$LOCK_DIR" 2>/dev/null; then
    print -r -- "$$" > "${LOCK_DIR}/pid"
    print -r -- "$(date -Is)" > "${LOCK_DIR}/started_at"
    print -r -- "$MODE" > "${LOCK_DIR}/mode"
    print -r -- "$WORKSPACE_ID" > "${LOCK_DIR}/workspace"
    return 0
  fi

  local existing_pid=""
  if [[ -f "${LOCK_DIR}/pid" ]]; then
    existing_pid="$(<"${LOCK_DIR}/pid")"
  fi

  if [[ -n "$existing_pid" ]] && ps -p "$existing_pid" >/dev/null 2>&1; then
    echo "[$(date -Is)] Another Codex $MODE poll is still running for workspace '$WORKSPACE_ID' (pid $existing_pid). Exiting." >&2
    exit 0
  fi

  echo "[$(date -Is)] Removing stale lock for workspace '$WORKSPACE_ID'." >&2
  rm -rf "$LOCK_DIR"

  if mkdir "$LOCK_DIR" 2>/dev/null; then
    print -r -- "$$" > "${LOCK_DIR}/pid"
    print -r -- "$(date -Is)" > "${LOCK_DIR}/started_at"
    print -r -- "$MODE" > "${LOCK_DIR}/mode"
    print -r -- "$WORKSPACE_ID" > "${LOCK_DIR}/workspace"
    return 0
  fi

  echo "[$(date -Is)] Unable to acquire automation lock: $LOCK_DIR" >&2
  exit 1
}

cleanup_lock() {
  if [[ -n "$LOCK_DIR" && -d "$LOCK_DIR" ]]; then
    local existing_pid=""
    if [[ -f "${LOCK_DIR}/pid" ]]; then
      existing_pid="$(<"${LOCK_DIR}/pid")"
    fi
    if [[ -z "$existing_pid" || "$existing_pid" == "$$" ]]; then
      rm -rf "$LOCK_DIR"
    fi
  fi
}

trap cleanup_lock EXIT INT TERM

acquire_lock

cd "$PROJECT_ROOT"

if [[ -z "$PROMPT_FILE" ]]; then
  if [[ "$MODE" == "lead" ]]; then
    PROMPT_FILE="$PROJECT_ROOT/scripts/prompts/codex-lead-poll.prompt.md"
  else
    PROMPT_FILE="$PROJECT_ROOT/scripts/prompts/codex-worker-poll.prompt.md"
  fi
fi

if [[ ! -f "$PROMPT_FILE" ]]; then
  echo "Prompt file not found: $PROMPT_FILE" >&2
  exit 1
fi

PROMPT_TEMPLATE="$(cat "$PROMPT_FILE")"
PROMPT="${PROMPT_TEMPLATE//__WORKSPACE_ID__/$WORKSPACE_ID}"
PROMPT="${PROMPT//__NAMESPACE__/$NAMESPACE}"

CMD=(codex exec -C "$PROJECT_ROOT")

if [[ -n "$MODEL" ]]; then
  CMD+=(-m "$MODEL")
fi

if [[ -n "$PROFILE" ]]; then
  CMD+=(-p "$PROFILE")
fi

CMD+=("$PROMPT")

echo "[$(date -Is)] Starting Codex $MODE poll for workspace '$WORKSPACE_ID' in namespace '$NAMESPACE'"
"${CMD[@]}"
echo "[$(date -Is)] Codex $MODE poll completed"
