# Codorq PostgreSQL Backup and Restore

Use this runbook before maintenance, upgrades, machine migrations, or disaster recovery. Codorq is a local-first workspace collaboration runtime; losing its durable state means losing workspace coordination history, task routing, review findings, QA evidence, long-term memory, and channel context.

---

## 1. Supported Environments & Versions

| Component | Supported Version / Requirement | Notes |
|:---|:---|:---|
| **PostgreSQL Server** | PostgreSQL 16 or later | Shared runtime backend. See the [installation requirements](../../README.md). |
| **Client Utilities** | `pg_dump` and `pg_restore` >= PostgreSQL server major version | Client utility version must match or exceed server version to support all archive features. |
| **Node.js** | Node.js 22.x | Required for Codorq runtime and CLI commands. |
| **Operating Systems** | macOS, Linux, and Linux inside WSL 2 | Standard shell tools (`bash`, `shasum` / `sha256sum`, `rsync`, `chmod`). |

---

## 2. Scope of Backup: Database & Companion State Contract

A Codorq backup is not complete with a PostgreSQL dump alone. Codorq maintains a dual-layer durable state architecture comprising relational data in PostgreSQL and Markdown/event documents on the local filesystem.

### Included in Durable Backup Scope

1. **PostgreSQL Database (`codorq.pg.dump`)**:
   - Custom-format dump (`--format=custom` / `-Fc`) containing all relational tables:
     - Workspaces & groups (`workspaces`, `workspace_groups`, `workspace_group_members`)
     - Tasks, dependencies, events & releases (`tasks`, `task_dependencies`, `task_events`, `releases`, `release_events`)
     - Code review findings & QA outcomes (`review_findings`, `qa_results`)
     - Structured memory records & full-text search indexes (`memory_docs`, `memory_candidates`)
     - Session records, messages & attachments (`sessions`, `messages`, `conversation_attachments`)
     - Terminal bindings & context measurements (`terminal_bindings`, `context_lifecycle_cycles`)
     - Migration tracking registry (`schema_migrations`)

2. **Companion Filesystem State (`${CODORQ_DIR}`, default `~/.codorq`)**:
   - `${CODORQ_DIR}/memory/`: Human-editable Markdown memory files (`MEMORY.md`, `daily.md`, `memory/session/*.md`).
   - `${CODORQ_DIR}/MEMORY.md`: Long-term curated project memory.
   - `${CODORQ_DIR}/events/`: Default append-only event directory when events are enabled.
   - `${CODORQ_DIR}/snapshots/`: Default snapshot directory.

The copy recipe below covers these default paths. Include the configured event and snapshot
directories if they are elsewhere. If your installation uses additional
durable state, preserve it separately using the paths configured for your installation.
For example, [Configuration](CONFIGURATION.md) documents filesystem-backed evidence,
attachments, and runtime data paths. Record their location and access permissions in
your recovery plan, and store configuration and credential material separately. A
restore drill must verify any of those stores that your workspace depends on.

### Excluded Disposable State (Do NOT Back Up)

The following directories contain machine-local, process-bound, or disposable cache artifacts:
- `${CODORQ_DIR}/payload-cache/` and legacy `${CODORQ_DIR}/.codorq/payload-cache/`: Ephemeral tool output caches managed with TTL.
- `${CODORQ_DIR}/tmp/`: Transient tool outputs and scratch files.
- `${CODORQ_DIR}/codorq-channel.sock` and other Unix domain sockets: Active process IPC sockets.
- `${CODORQ_DIR}/runtime-logs/`: Process output logs (retain only if troubleshooting ongoing runtime crashes).
- `node_modules/` and build outputs (`dist/`, `web/dist/`).

---

## 3. Consistency Boundary & State Freezing

To guarantee transactional consistency across both PostgreSQL and companion Markdown/event files, take backups during a **quiet runtime state**.

### Graceful Runtime Drain and Stop

1. **Drain Active Work**:
   Set affected workspaces to `draining` and let active work reach a safe boundary. Verify that separate MCP instances, hooks, agents and automation will also stop writing to this database and data directory.
2. **Stop Codorq Runtime Process**:
   Stop the running instance with its process supervisor or send `SIGTERM` to the Codorq process. Use the actual service name if a supervisor manages it.
   - In `codorq up`, receiving `SIGTERM` cleanly shuts down the MCP HTTP server, the Web UI dashboard, and the local channel server socket.
3. **Verify Listener Termination**:
   Ensure no background processes hold open connections or listeners on the MCP HTTP port (`8787`) or Web UI port (`4173`):
   ```bash
   lsof -i :8787 -i :4173
   ```
   *Expected output: No listening processes.*

Keep all writers stopped through the database dump and companion copy. Stopping one runtime instance cannot quiesce independent clients or automation.

---

## 4. Private Credential Handling & Pre-Flight Space Check

### Credential Safety Rules

- **No Cleartext Credentials in Process Arguments or Logs**: Never pass database passwords or connection URLs containing credentials as command-line arguments to `pg_dump`, `pg_restore`, `psql`, or `createdb`. Doing so exposes secrets in process listings (`ps aux`), audit logs, and shell history.
- **Discrete Environment Variables**: Configure credentials via discrete split variables:
  - `CODORQ_PG_HOST` (default `localhost`)
  - `CODORQ_PG_PORT` (default `5432`)
  - `CODORQ_PG_USER`
  - `CODORQ_PG_DATABASE` (default `codorq`)
  - `CODORQ_PG_PASSWORD`
- **Libpq Variable Forwarding**: Pass connection parameters directly through libpq environment variables (`PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGPASSWORD`).
  - If the runtime uses `CODORQ_PG_URL`, configure the equivalent host, port, role, database and TLS settings for libpq before running this recipe. Put only the database name in `PGDATABASE`; a URL in that environment variable does not select the endpoint.
  - **Preserve Absent-Password Semantics**: Do NOT set `PGPASSWORD=""` when `CODORQ_PG_PASSWORD` is unset. Forward an explicitly supplied `CODORQ_PG_PASSWORD`, including an empty value. This preserves native libpq credentials fallback (e.g. `~/.pgpass` or peer authentication) without overriding them with an empty string.
- **Libpq TLS, Set Per Server**: `CODORQ_PG_SSL` and `CODORQ_PG_SSL_REJECT_UNAUTHORIZED` configure only the Codorq runtime's own connections. `psql`, `pg_dump`, `pg_restore`, `createdb` and `dropdb` use libpq's TLS settings, and `npm run db:backup` does not translate `CODORQ_PG_SSL` either. Set them explicitly for each server:
  - `PGSSLMODE=verify-full` encrypts the connection, verifies the server certificate chain and checks that `PGHOST` matches the host name in the certificate. Connect by that host name, not by an address the certificate does not name.
  - `PGSSLROOTCERT` names the CA certificate file when it is not `~/.postgresql/root.crt`; PostgreSQL 16 also accepts `PGSSLROOTCERT=system` for the operating system's trusted CAs.
  - `PGSSLMODE=disable` is only for an intentionally non-TLS connection to a trusted local server over TCP.
  - Leaving `PGSSLMODE` unset means libpq's `prefer`, which silently accepts an unencrypted or unverified connection. The recipes below therefore refuse to run without an explicit value.
  - The backup source (section 5) and the isolated restore target (section 6) are configured independently. The restore recipe clears every TLS setting inherited from the source shell before applying its own.
- **Strict File Permissions**: Keep the backup root accessible only to its owner (`0700`). Protect each detached copy of the dump or its companion files to the same standard.
- **Manifest Sanitization**: The generated backup manifest must state `"credentialsSaved": false` and exclude all passwords, connection URLs, or auth tokens.

### Free-Space Pre-Flight Check

Before initiating a dump or restore, verify that the destination filesystem has sufficient free space.
- **Requirement**: Free space must be at least **2.5x** the current PostgreSQL database size plus companion file size.

```bash
# After setting the libpq connection as shown below, check the selected database.
psql -v ON_ERROR_STOP=1 -c "SELECT current_database(), pg_size_pretty(pg_database_size(current_database())) AS db_size;"

# Check available disk space on backup mount
df -h "${BACKUP_DIR:-$HOME/codorq-backups}"
```

---

## 5. Backup Procedure & Atomic Manifest Generation

### Step 1: Set Up Secure Staging Directory

```bash
set -euo pipefail
umask 077

export CODORQ_DIR="${CODORQ_DIR:-$HOME/.codorq}"
export BACKUP_DIR="$HOME/codorq-backups/$(date -u +%Y%m%d-%H%M%SZ)"
mkdir -p "$(dirname "$BACKUP_DIR")"
mkdir -m 0700 "$BACKUP_DIR"
```

### Step 2: Resolve Unified Source Connection & Capture Baseline Inventory (Fail-Closed)

Resolve **one single source connection** used identically by both baseline capture and `pg_dump`. This prevents connection divergence between inventory capture and the dump archive. Any query failure halts the backup immediately (`set -euo pipefail` and `ON_ERROR_STOP=1`). If you use a custom Codorq schema, set the libpq search path to it for the inventory queries in backup and restore:

```bash
# Resolve a single source connection. If Codorq uses a URL, first set its
# equivalent split settings for this shell. Review the resulting endpoint and TLS settings.
unset PGSERVICE PGSERVICEFILE PGHOSTADDR
export PGHOST="${CODORQ_PG_HOST:-localhost}"
export PGPORT="${CODORQ_PG_PORT:-5432}"
export PGUSER="${CODORQ_PG_USER:?CODORQ_PG_USER must be set}"
export PGDATABASE="${CODORQ_PG_DATABASE:-codorq}"
if [[ "${CODORQ_PG_PASSWORD+x}" == x ]]; then
  export PGPASSWORD="$CODORQ_PG_PASSWORD"
fi

# TLS for the source server, set in libpq terms (CODORQ_PG_SSL does not apply here).
# Example: export PGSSLMODE=verify-full PGSSLROOTCERT=/path/to/source-ca.pem
: "${PGSSLMODE:?Set PGSSLMODE for the source server: verify-full, or disable only for a trusted non-TLS local TCP server}"
export PGSSLMODE

psql -v ON_ERROR_STOP=1 -c 'SELECT current_database(), current_user, current_schema();'

PSQL_BASELINE=(psql -v ON_ERROR_STOP=1 -t -A)

BASE_LATEST_MIGRATION=$("${PSQL_BASELINE[@]}" -c "SELECT id FROM schema_migrations ORDER BY applied_at DESC LIMIT 1;")
if [[ -z "$BASE_LATEST_MIGRATION" ]]; then
  echo "FATAL: Failed to query latest migration from schema_migrations. Aborting backup."
  exit 1
fi

BASE_WORKSPACES=$("${PSQL_BASELINE[@]}" -c "SELECT count(*) FROM workspaces;")
BASE_TASKS=$("${PSQL_BASELINE[@]}" -c "SELECT count(*) FROM tasks;")
BASE_FINDINGS=$("${PSQL_BASELINE[@]}" -c "SELECT count(*) FROM review_findings;")
BASE_QA=$("${PSQL_BASELINE[@]}" -c "SELECT count(*) FROM qa_results;")
BASE_MEMORY=$("${PSQL_BASELINE[@]}" -c "SELECT count(*) FROM memory_docs;")
BASE_MESSAGES=$("${PSQL_BASELINE[@]}" -c "SELECT count(*) FROM messages;")
BASE_EVENTS=$("${PSQL_BASELINE[@]}" -c "SELECT count(*) FROM task_events;")

# Validate that baseline counts were captured as integers
for val in "$BASE_WORKSPACES" "$BASE_TASKS" "$BASE_FINDINGS" "$BASE_QA" "$BASE_MEMORY" "$BASE_MESSAGES" "$BASE_EVENTS"; do
  if ! [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "FATAL: Failed to capture baseline table count as an integer (got '$val'). Aborting."
    exit 1
  fi
done
```

### Step 3: Create Custom-Format PostgreSQL Dump to Staging

Dump to a temporary file first using the exact same resolved source connection:

```bash
TEMP_DUMP="$BACKUP_DIR/codorq.pg.dump.tmp"
FINAL_DUMP="$BACKUP_DIR/codorq.pg.dump"

# Run pg_dump with credentials in environment only; no secrets or URLs in argv
pg_dump --format=custom --file="$TEMP_DUMP"

# Lock permissions immediately
chmod 0600 "$TEMP_DUMP"
```

### Step 4: Archive Companion Filesystem State & Generate Checksum Inventory

Archive companion state with strict error checking. Do not discard errors: if an existing companion directory fails to copy, abort the backup immediately (fail closed).

```bash
mkdir -p "$BACKUP_DIR/companion"
chmod 0700 "$BACKUP_DIR/companion"

# Markdown memory documents (fail-closed if path exists and copy fails)
if [ -d "$CODORQ_DIR/memory" ]; then
  rsync -a "$CODORQ_DIR/memory/" "$BACKUP_DIR/companion/memory/"
fi

# Curated long-term memory
if [ -f "$CODORQ_DIR/MEMORY.md" ]; then
  cp -p "$CODORQ_DIR/MEMORY.md" "$BACKUP_DIR/companion/MEMORY.md"
fi

# Append-only events (optional)
if [ -d "$CODORQ_DIR/events" ]; then
  rsync -a "$CODORQ_DIR/events/" "$BACKUP_DIR/companion/events/"
fi

# Snapshots (optional)
if [ -d "$CODORQ_DIR/snapshots" ]; then
  rsync -a "$CODORQ_DIR/snapshots/" "$BACKUP_DIR/companion/snapshots/"
fi

# Inventory and hash companion files into companion.sha256
(cd "$BACKUP_DIR/companion" && find . -type f ! -name ".DS_Store" -exec shasum -a 256 {} + | sort) > "$BACKUP_DIR/companion.sha256"
chmod 0600 "$BACKUP_DIR/companion.sha256"

COMPANION_MANIFEST_SHA256=$(shasum -a 256 "$BACKUP_DIR/companion.sha256" | awk '{print $1}')
COMPANION_FILE_COUNT=$(wc -l < "$BACKUP_DIR/companion.sha256" | tr -d ' ')
```

### Step 5: Verify Archive Integrity & Finalize Atomically

1. Verify the dump header and table of contents without restoring:
   ```bash
   pg_restore --list "$TEMP_DUMP" >/dev/null || { echo "ERROR: Corrupt dump header!"; exit 1; }
   ```
2. Compute SHA-256 hash and byte size:
   ```bash
   DUMP_BYTES=$(stat -f%z "$TEMP_DUMP" 2>/dev/null || stat -c%s "$TEMP_DUMP")
   DUMP_SHA256=$(shasum -a 256 "$TEMP_DUMP" | awk '{print $1}')
   ```
3. Atomically promote the staging dump to final:
   ```bash
   mv "$TEMP_DUMP" "$FINAL_DUMP"
   ```
4. Emit structured, machine-verifiable `BACKUP.json` manifest via a temporary file, promoted atomically only after dump verification, companion copy, and checksums succeed:
   ```bash
   cat <<EOF > "$BACKUP_DIR/BACKUP.json.tmp"
   {
     "version": "1.0",
     "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
     "databaseEngine": "postgres",
     "dumpFile": "codorq.pg.dump",
     "bytes": $DUMP_BYTES,
     "sha256": "$DUMP_SHA256",
     "archiveListVerified": true,
     "credentialsSaved": false,
     "expectedBaseline": {
       "latestMigration": "$BASE_LATEST_MIGRATION",
       "counts": {
         "workspaces": $BASE_WORKSPACES,
         "tasks": $BASE_TASKS,
         "reviewFindings": $BASE_FINDINGS,
         "qaResults": $BASE_QA,
         "memoryDocs": $BASE_MEMORY,
         "messages": $BASE_MESSAGES,
         "taskEvents": $BASE_EVENTS
       }
     },
     "companionState": {
       "manifestFile": "companion.sha256",
       "manifestSha256": "$COMPANION_MANIFEST_SHA256",
       "fileCount": $COMPANION_FILE_COUNT,
       "memoryDocs": $([ -d "$BACKUP_DIR/companion/memory" ] && echo true || echo false),
       "memoryMd": $([ -f "$BACKUP_DIR/companion/MEMORY.md" ] && echo true || echo false),
       "events": $([ -d "$BACKUP_DIR/companion/events" ] && echo true || echo false),
       "snapshots": $([ -d "$BACKUP_DIR/companion/snapshots" ] && echo true || echo false)
     }
   }
   EOF
   mv "$BACKUP_DIR/BACKUP.json.tmp" "$BACKUP_DIR/BACKUP.json"
   chmod 0600 "$BACKUP_DIR/BACKUP.json"
   ```

### Backup Retention & Rotational Policy

- **Local Rotational Schedule**: Keep at least 7 daily backups and 4 weekly backups.
- **Off-Site Storage**: When copying backups to remote storage, encrypt the archive directory using GPG or `age` public key encryption:
  ```bash
  tar -czf - -C "$BACKUP_DIR" . | gpg --encrypt --recipient ops@company.com -o "codorq-backup-$(basename "$BACKUP_DIR").tar.gz.gpg"
  ```
- **Never Upload Unencrypted Backups or Credentials.**

---

## 6. Isolated New-Database Restore Procedure (Exact Commands & Verification)

> [!IMPORTANT]
> **Safety Guard**: NEVER perform an untested restore directly into a live production database. Always perform an isolated restore into a dedicated verification database first. Merely listing an archive (`pg_restore --list`) is **not** proof of restoreability.

### Step 1: Pre-Restore Integrity & Manifest Field Verification (Fail-Closed)

Verify the dump's integrity, manifest fields, and companion files before provisioning any database:

```bash
set -euo pipefail

export RESTORE_SOURCE="/path/to/codorq-backups/YYYYMMDD-HHMMSSZ"
test -f "$RESTORE_SOURCE/BACKUP.json" || { echo "FATAL: Missing BACKUP.json"; exit 1; }
test -f "$RESTORE_SOURCE/codorq.pg.dump" || { echo "FATAL: Missing codorq.pg.dump"; exit 1; }
test -f "$RESTORE_SOURCE/companion.sha256" || { echo "FATAL: Missing companion.sha256"; exit 1; }

# 1.1 Verify PostgreSQL dump checksum
EXPECTED_DUMP_SHA=$(grep '"sha256"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | cut -d'"' -f4)
ACTUAL_DUMP_SHA=$(shasum -a 256 "$RESTORE_SOURCE/codorq.pg.dump" | awk '{print $1}')

if [[ "$EXPECTED_DUMP_SHA" != "$ACTUAL_DUMP_SHA" ]]; then
  echo "FATAL: Dump SHA-256 mismatch! Expected: $EXPECTED_DUMP_SHA, Actual: $ACTUAL_DUMP_SHA"
  exit 1
fi
echo "Dump SHA-256 verification PASS."

# 1.2 Verify companion manifest checksum against BACKUP.json
EXPECTED_COMPANION_SHA=$(grep '"manifestSha256"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | cut -d'"' -f4)
ACTUAL_COMPANION_SHA=$(shasum -a 256 "$RESTORE_SOURCE/companion.sha256" | awk '{print $1}')

if [[ "$EXPECTED_COMPANION_SHA" != "$ACTUAL_COMPANION_SHA" ]]; then
  echo "FATAL: Companion manifest SHA-256 mismatch! Expected: $EXPECTED_COMPANION_SHA, Actual: $ACTUAL_COMPANION_SHA"
  exit 1
fi

# 1.3 Verify every companion file against companion.sha256
test -d "$RESTORE_SOURCE/companion"
if [[ -s "$RESTORE_SOURCE/companion.sha256" ]]; then
  (cd "$RESTORE_SOURCE/companion" && shasum -a 256 -c ../companion.sha256)
fi
echo "Companion state SHA-256 verification PASS."

# 1.4 Validate required manifest fields before provisioning database
EXPECTED_MIGRATION=$(grep '"latestMigration"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | cut -d'"' -f4)
if [[ -z "$EXPECTED_MIGRATION" ]]; then
  echo "FATAL: BACKUP.json missing required 'latestMigration' field!"
  exit 1
fi

for key in workspaces tasks reviewFindings qaResults memoryDocs messages taskEvents; do
  val=$(grep "\"$key\"" "$RESTORE_SOURCE/BACKUP.json" | head -n1 | tr -dc '0-9')
  if [[ -z "$val" ]]; then
    echo "FATAL: BACKUP.json missing required baseline count for '$key'!"
    exit 1
  fi
done
echo "Manifest structure and required fields verification PASS."
```

### Step 2: Establish Single Isolated Connection, Collision Pre-Flight & Signal-Safe Teardown Trap

Enforce one explicit, validated isolated connection for all creation, restore, check, and teardown commands, guarded by an automatic shell cleanup trap:

```bash
# Setup signal-safe fail-closed teardown trap
TARGET_CREATED=false
IN_CLEANUP=false

cleanup() {
  local exit_code=$?
  if [[ "$IN_CLEANUP" == "true" ]]; then
    return
  fi
  IN_CLEANUP=true
  trap - EXIT INT TERM

  if [[ "$TARGET_CREATED" == "true" ]]; then
    echo "Teardown: dropping isolated verification database $ISOLATED_DB..."
    if ! dropdb --maintenance-db="$ISOLATED_MAINT_DB" "$ISOLATED_DB"; then
      echo "ERROR: Failed to drop isolated database $ISOLATED_DB during cleanup!" >&2
      exit 1
    fi
  fi
  exit "$exit_code"
}

on_signal() {
  local sig="$1"
  echo "INTERRUPTED: Received signal $sig. Aborting and cleaning up..." >&2
  exit 130
}

trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
trap cleanup EXIT

# Clear any inherited production connection and TLS overrides
unset CODORQ_PG_URL PGSERVICE PGSERVICEFILE PGDATABASE PGHOSTADDR
unset PGSSLMODE PGSSLROOTCERT PGSSLCERT PGSSLKEY PGSSLCRL PGSSLCRLDIR

# Require explicit isolated endpoint and maintenance database
export PGHOST="${CODORQ_ISOLATED_PGHOST:?CODORQ_ISOLATED_PGHOST must be explicitly set (e.g. localhost)}"
export PGPORT="${CODORQ_ISOLATED_PGPORT:?CODORQ_ISOLATED_PGPORT must be explicitly set}"
export PGUSER="${CODORQ_ISOLATED_PGUSER:?CODORQ_ISOLATED_PGUSER must be explicitly set}"
if [[ "${CODORQ_ISOLATED_PGPASSWORD+x}" == x ]]; then
  export PGPASSWORD="$CODORQ_ISOLATED_PGPASSWORD"
else
  unset PGPASSWORD
fi

# TLS for the isolated target, independent of the source settings
export PGSSLMODE="${CODORQ_ISOLATED_PGSSLMODE:?CODORQ_ISOLATED_PGSSLMODE must be explicitly set (verify-full, or disable only for a trusted non-TLS local TCP target)}"
if [[ -n "${CODORQ_ISOLATED_PGSSLROOTCERT:-}" ]]; then
  export PGSSLROOTCERT="$CODORQ_ISOLATED_PGSSLROOTCERT"
fi
ISOLATED_MAINT_DB="${CODORQ_ISOLATED_MAINT_DB:-postgres}"

# Generate unique isolated database name matching strict temporary pattern
ISOLATED_DB="codorq_isolated_verify_$(date +%s)"

# Safeguard 1: Refuse if isolated name matches production database name
PROD_DB="${CODORQ_PG_DATABASE:-codorq}"
if [[ "$ISOLATED_DB" == "$PROD_DB" ]]; then
  echo "FATAL: Isolated database matches production database name!"
  exit 1
fi

# Safeguard 2: Verify target database does not already exist on isolated server (fail on connection error)
DB_EXISTS=$(psql -v ON_ERROR_STOP=1 -d "$ISOLATED_MAINT_DB" -t -A -c \
  "SELECT count(*) FROM pg_database WHERE datname = '$ISOLATED_DB';")

if [[ "$DB_EXISTS" -ne 0 ]]; then
  echo "FATAL: Isolated database $ISOLATED_DB already exists on target server!"
  exit 1
fi

# Create isolated target database through maintenance connection
createdb --maintenance-db="$ISOLATED_MAINT_DB" "$ISOLATED_DB"
TARGET_CREATED=true
echo "Created isolated target database: $ISOLATED_DB"
```

### Step 3: Execute `pg_restore` with Fail-Closed Flags

Execute the restore with `--exit-on-error`, `--no-owner`, and `--no-privileges`:

```bash
pg_restore \
  -d "$ISOLATED_DB" \
  --exit-on-error \
  --no-owner \
  --no-privileges \
  "$RESTORE_SOURCE/codorq.pg.dump"

echo "pg_restore execution completed successfully without error."
```

*Rationale for flags*:
- `--exit-on-error`: Fails immediately on any SQL syntax error, missing dependency, or table corruption rather than silently ignoring errors.
- `--no-owner`: Prevents role mapping conflicts when restoring on a different machine or under a different PostgreSQL username.
- `--no-privileges`: Avoids permission grant errors when restoring in different administrative environments.

### Step 4: Programmatic Verification of Schema, Relational Integrity & Data Completeness

Archive listing proves only that the file header is valid. A true verification validates schema migration status, table record inventories, relational foreign-key consistency, and search indexes.

```bash
# Helper pointing psql to the isolated verification target with strict error stopping
PSQL_CMD=(psql -v ON_ERROR_STOP=1 -d "$ISOLATED_DB" -t -A)
```

#### 4.1 Schema Compatibility Check
Compare latest applied migration against the expected baseline recorded in `BACKUP.json`:
```bash
RESTORED_LATEST_MIGRATION=$("${PSQL_CMD[@]}" -c "SELECT id FROM schema_migrations ORDER BY applied_at DESC LIMIT 1;")

if [[ "$RESTORED_LATEST_MIGRATION" != "$EXPECTED_MIGRATION" ]]; then
  echo "FATAL: Schema migration mismatch! Restored: $RESTORED_LATEST_MIGRATION, Expected: $EXPECTED_MIGRATION"
  exit 1
fi
echo "Schema migration verification PASS ($RESTORED_LATEST_MIGRATION)."
```

#### 4.2 Table Count & Record Inventory Programmatic Comparison
Query restored counts and programmatically compare them against `expectedBaseline` counts in `BACKUP.json`:
```bash
RESTORED_WORKSPACES=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM workspaces;")
RESTORED_TASKS=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM tasks;")
RESTORED_FINDINGS=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM review_findings;")
RESTORED_QA=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM qa_results;")
RESTORED_MEMORY=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM memory_docs;")
RESTORED_MESSAGES=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM messages;")
RESTORED_EVENTS=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM task_events;")

EXP_WORKSPACES=$(grep '"workspaces"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | tr -dc '0-9')
EXP_TASKS=$(grep '"tasks"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | tr -dc '0-9')
EXP_FINDINGS=$(grep '"reviewFindings"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | tr -dc '0-9')
EXP_QA=$(grep '"qaResults"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | tr -dc '0-9')
EXP_MEMORY=$(grep '"memoryDocs"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | tr -dc '0-9')
EXP_MESSAGES=$(grep '"messages"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | tr -dc '0-9')
EXP_EVENTS=$(grep '"taskEvents"' "$RESTORE_SOURCE/BACKUP.json" | head -n1 | tr -dc '0-9')

diffs=0
compare_count() {
  local name="$1" restored="$2" expected="$3"
  if [[ "$restored" -ne "$expected" ]]; then
    echo "FATAL: Count mismatch on $name! Restored: $restored, Expected: $expected"
    diffs=$((diffs + 1))
  else
    echo "  - $name: $restored (matches manifest)"
  fi
}

echo "Validating restored table inventory against manifest baseline:"
compare_count "workspaces" "$RESTORED_WORKSPACES" "$EXP_WORKSPACES"
compare_count "tasks" "$RESTORED_TASKS" "$EXP_TASKS"
compare_count "review_findings" "$RESTORED_FINDINGS" "$EXP_FINDINGS"
compare_count "qa_results" "$RESTORED_QA" "$EXP_QA"
compare_count "memory_docs" "$RESTORED_MEMORY" "$EXP_MEMORY"
compare_count "messages" "$RESTORED_MESSAGES" "$EXP_MESSAGES"
compare_count "task_events" "$RESTORED_EVENTS" "$EXP_EVENTS"

if [[ "$diffs" -gt 0 ]]; then
  echo "FATAL: $diffs table count discrepancies detected between backup manifest and restored database!"
  exit 1
fi
echo "Table record inventory verification PASS."
```

#### 4.3 Relational & Foreign Key Integrity Validation
Verify referential consistency to ensure no orphaned relational records exist:
```bash
ORPHAN_FINDINGS=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM review_findings f LEFT JOIN tasks t ON f.task_id = t.id WHERE t.id IS NULL;")
ORPHAN_QA=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM qa_results q LEFT JOIN tasks t ON q.task_id = t.id WHERE t.id IS NULL;")
ORPHAN_MESSAGES=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM messages m LEFT JOIN sessions s ON m.session_id = s.id WHERE s.id IS NULL;")

if [[ "$ORPHAN_FINDINGS" -ne 0 ]]; then
  echo "FATAL: Referential integrity violation: $ORPHAN_FINDINGS orphan review_findings detected!"
  exit 1
fi
if [[ "$ORPHAN_QA" -ne 0 ]]; then
  echo "FATAL: Referential integrity violation: $ORPHAN_QA orphan qa_results detected!"
  exit 1
fi
if [[ "$ORPHAN_MESSAGES" -ne 0 ]]; then
  echo "FATAL: Referential integrity violation: $ORPHAN_MESSAGES orphan messages detected!"
  exit 1
fi
echo "Referential integrity verification PASS (0 orphan findings, 0 orphan QA results, 0 orphan messages)."
```

#### 4.4 PostgreSQL Full-Text Search Readiness Check
Confirm that `content_search_vector` (`tsvector`) is populated and its GIN index is valid according to the Codorq PostgreSQL schema (`src/db/postgres_schema.ts`):
```bash
UNINDEXED_DOCS=$("${PSQL_CMD[@]}" -c "SELECT count(*) FROM memory_docs WHERE content_search_vector IS NULL AND length(content) > 0;")
GIN_INDEX_VALID=$("${PSQL_CMD[@]}" -c "SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = 'memory_docs'::regclass AND c.relname = 'idx_memory_docs_fts';")

if [[ "$UNINDEXED_DOCS" -ne 0 ]]; then
  echo "FATAL: Full-text search check failed: $UNINDEXED_DOCS memory_docs have NULL content_search_vector!"
  exit 1
fi
if [[ "$GIN_INDEX_VALID" != "t" ]]; then
  echo "FATAL: Full-text search GIN index idx_memory_docs_fts is missing or invalid (indisvalid='$GIN_INDEX_VALID')!"
  exit 1
fi
echo "PostgreSQL full-text search index verification PASS (0 unindexed docs, GIN index valid)."
```

### Step 5: Teardown & Clean Target Cleanup

After all verification passes cleanly, drop the temporary verification database and reset the trap flag:

```bash
echo "=== Isolated Restore Verification PASSED Cleanly ==="

dropdb --maintenance-db="$ISOLATED_MAINT_DB" "$ISOLATED_DB"
TARGET_CREATED=false
echo "Cleanly tore down isolated verification database: $ISOLATED_DB"
```

---

## 7. Non-Production Verification Boundary & Scope Separation

> [!WARNING]
> **Strict Scope Boundary**:
> This runbook is strictly authorized for non-destructive isolated restore verification.
> **No production restore, destructive `--clean` overwrite, companion state replacement, or agent re-registration is authorized under this procedure.**

Any production disaster-recovery restore or cutover involves operational downtime, active session termination, and potential state divergence. Such actions require:
1. A recovery plan that identifies the separate target server and database.
2. A rollback procedure and pre-cutover safety backup.
3. Explicit operator authorization.

Never execute destructive commands (such as `pg_restore --clean` or recursive rsync overwrites) against the production PostgreSQL database or live `~/.codorq` directory during routine verification.

---
