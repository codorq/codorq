#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
root=$(pwd -P)
if [[ $(git rev-parse --is-inside-work-tree 2>/dev/null) != true || $(git rev-parse --show-prefix) != '' ]]; then
  echo 'Secret scan must run from the repository root.' >&2
  exit 2
fi
if ! command -v gitleaks >/dev/null || [[ $(gitleaks version 2>/dev/null) != 8.30.1 ]]; then
  echo 'Install Gitleaks 8.30.1 to run this check.' >&2
  exit 2
fi

ignore_file="$root/.gitleaksignore"
# Fingerprints of private history stay out of the public export, which has its own single commit.
private_ignore_file="$root/.gitleaksignore-private"
config_file="$root/.github/security/gitleaks.toml"
if [[ ! -f $ignore_file || -L $ignore_file || ! -f $config_file || -L $config_file ||
      -L $private_ignore_file || ( -e $private_ignore_file && ! -f $private_ignore_file ) ]]; then
  echo 'Secret scan requires regular repository policy files.' >&2
  exit 2
fi
fingerprint='^[0-9a-f]{40}:[^[:space:]:][^:]*:[a-z0-9-]+:[1-9][0-9]*$'
justification='^#[[:space:]]+[^[:space:]]'
ignore_files=("$ignore_file")
[[ -f $private_ignore_file ]] && ignore_files+=("$private_ignore_file")
for file in "${ignore_files[@]}"; do
  described=false
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line =~ $fingerprint ]] && $described; then
      described=false
    elif [[ $line =~ $justification ]]; then
      described=true
    elif [[ -z $line ]]; then
      described=false
    else
      echo "Invalid ${file##*/} entry. Use a commit-scoped fingerprint with a preceding reason." >&2
      exit 2
    fi
  done < "$file"
done
if [[ ${#ignore_files[@]} -gt 1 ]]; then
  ignore_file=$(mktemp)
  trap 'rm -f -- "$ignore_file"' EXIT
  for file in "${ignore_files[@]}"; do cat -- "$file"; echo; done > "$ignore_file"
fi

scan_args=()
if [[ $# == 0 ]]; then
  scan_args=(--staged)
elif [[ $# == 1 && $1 == --history ]]; then
  scan_args=(--log-opts='--full-history --diff-merges=first-parent --no-ext-diff --no-textconv --no-renames --text HEAD')
elif [[ $# == 2 && $1 == --since && $2 =~ ^[0-9a-f]{40}$ ]] && git cat-file -e "$2^{commit}" 2>/dev/null; then
  scan_args=(--log-opts="--full-history --diff-merges=first-parent --no-ext-diff --no-textconv --no-renames --text $2..HEAD")
else
  echo 'Usage: bash scripts/scan-secrets.sh [--history | --since <full-base-sha>]' >&2
  exit 2
fi

status=0
# Keep all scanner output private. A log message can contain more than the matched value.
GIT_OPTIONAL_LOCKS=0 gitleaks git --no-banner --redact=100 --ignore-gitleaks-allow \
  --config "$config_file" --gitleaks-ignore-path "$ignore_file" \
  --exit-code 42 --timeout 180 "${scan_args[@]}" . >/dev/null 2>&1 || status=$?
case "$status" in
  0) echo 'Secret scan passed.' ;;
  42) echo 'Potential secret detected. Inspect the scanned Git changes privately.' >&2 ;;
  *) echo 'Secret scan could not finish. Check the scanner version, configuration and Git history.' >&2 ;;
esac
exit "$status"
