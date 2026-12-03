# Start Here

Two paths. Pick the one that describes you, and ignore the other.

| Your situation | Go to |
| --- | --- |
| **First installation**: this machine has never run Codorq | [First installation](#first-installation) |
| **Upgrade**: you already run an earlier Codorq version | [Upgrade an existing installation](#upgrade-an-existing-installation) |

## First installation

You need Node.js 22.x, npm 10 or newer, and PostgreSQL 16 or newer. tmux is recommended for
terminal-backed agents; without it the MCP workflow still runs, but there is no pane binding and
no prompt delivery.

In a source checkout, install and build:

```bash
npm ci && npm run build:all
```

Codorq 1.0 is distributed as source only.

Then export your PostgreSQL connection and TLS settings. Replace `<pg-user>:<pg-password>` with an existing PostgreSQL login that can connect to the maintenance database (`postgres`, or `template1` if the target database is `postgres`) and run migrations on the target database (`npm run postgres:init` never creates a login role, needs `CREATEDB` only to create a missing target database, and connects its initial maintenance check using `CODORQ_PG_URL` directly; `CODORQ_PG_SSL` configures `db-migrate`, `up`, and workspace CLI commands). Use `CODORQ_PG_SSL=false` only for a trusted local/loopback PostgreSQL server without a TLS certificate; keep `CODORQ_PG_SSL=true` elsewhere, and export the same variables in any second shell running Codorq CLI commands:

```bash
export CODORQ_PG_URL="postgres://<pg-user>:<pg-password>@localhost:5432/codorq"
export CODORQ_PG_SSL=false
npm run postgres:init
npm run up
```

Open `http://127.0.0.1:4173/app`, then **Settings → System → Environment** and fix what it reports
for the agent families you use. Continue with [Quick Start](../user/QUICK_START.md) to run a
first task handoff.

## Upgrade an existing installation

Only an upgrade needs [RELEASE_HISTORY.md](RELEASE_HISTORY.md). Read the 1.0 compatibility
boundary before starting. Your database and `CODORQ_DIR` (`~/.codorq` unless you
set it elsewhere) live outside the Codorq checkout. Always preserve the old checkout directory
until the new installation is verified.

1. Drain active workspaces (`workspace_set_status` to `draining`) and stop the runtime (`Ctrl-C`
   in the `npm run up` pane or `SIGTERM`), all agent CLIs, and any other writers. Verify no
   listeners remain on ports `8787` and `4173` (`lsof -i :8787 -i :4173`).
2. While all writers are stopped, follow the canonical matched-backup procedure in
   [Backup and Restore](../user/BACKUP_AND_RESTORE.md) to create a timestamped backup directory
   containing `codorq.pg.dump`, the matching `CODORQ_DIR` copy, SHA-256 checksums, and manifest,
   and verify the backup on an **isolated target** before running any migration (keep isolated
   restore verification separate from operator-approved live recovery).
3. Prepare the new version in a **separate** checkout directory (do not pull over the preserved
   old checkout) and build it from source with `npm ci && npm run build:all`.
4. Review pending migrations before applying them:
   `node dist/index.js db-migrate --dry-run`, then `node dist/index.js db-migrate` and
   `npm run db:status`.
5. Reinstall the hooks from the new directory: `node dist/index.js hooks-install`, then check them
   with `node dist/index.js hooks-doctor`.
6. Start `npm run up` from the new checkout with the same environment as before and check
   `curl http://127.0.0.1:8787/health`.

If verification fails, stop all writers. For an approved live rollback, follow the rollback steps in
[Quick Start: Upgrade an existing installation](../user/QUICK_START.md#9-upgrade-an-existing-installation).
