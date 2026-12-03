#!/usr/bin/env bash
# Backup the Codorq Postgres database.
# Honors the same connection precedence as Codorq itself:
#   1) CODORQ_PG_URL wins outright
#   2) otherwise assemble from CODORQ_PG_* split vars
# Usage: npm run db:backup [output-file]
set -euo pipefail

out="${1:-codorq-backup-$(date +%Y%m%d-%H%M%S).dump}"

if [[ -n "${CODORQ_PG_URL:-}" ]]; then
  pg_dump --format=custom --file="$out" "$CODORQ_PG_URL"
else
  host="${CODORQ_PG_HOST:-localhost}"
  port="${CODORQ_PG_PORT:-5432}"
  user="${CODORQ_PG_USER:?CODORQ_PG_USER (or CODORQ_PG_URL) must be set}"
  database="${CODORQ_PG_DATABASE:-codorq}"

  # Keep split credentials in libpq variables rather than assembling a URI. This preserves every
  # password byte (including URI punctuation) without exposing it in pg_dump's argument list. An
  # explicitly supplied empty CODORQ_PG_PASSWORD is still forwarded; when it is absent, libpq's
  # existing PGPASSWORD/.pgpass mechanisms remain available.
  if [[ "${CODORQ_PG_PASSWORD+x}" == x ]]; then
    PGHOST="$host" PGPORT="$port" PGUSER="$user" PGDATABASE="$database" PGPASSWORD="$CODORQ_PG_PASSWORD" \
      pg_dump --format=custom --file="$out"
  else
    PGHOST="$host" PGPORT="$port" PGUSER="$user" PGDATABASE="$database" \
      pg_dump --format=custom --file="$out"
  fi
fi

echo "Backup written to $out"
