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
npm install && npm run build:all
```

In a prebuilt release archive, run `npm install --omit=dev` instead.

Then create a database and start the runtime:

```bash
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" \
CODORQ_PG_SSL=false \
npm run postgres:init

CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" \
CODORQ_PG_SSL=false \
npm run up
```

Open `http://127.0.0.1:4173/app`, then **Settings → System → Environment** and fix what it reports
for the agent families you use. The Quick Start (`docs/user/QUICK_START.md` in a source checkout,
`QUICK_START.md` in a release archive) continues to a first task handoff.

## Upgrade an existing installation

Only an upgrade needs [RELEASE_HISTORY.md](RELEASE_HISTORY.md): read the compatibility boundary
of every version after the one you run. Your database and `CODORQ_DIR` (`~/.codorq` unless you
set it elsewhere) live outside the Codorq directory.

1. Back up the database with your normal connection environment:
   `npm run db:backup codorq-preupgrade.dump`
2. Press `Ctrl-C` in the pane running `npm run up`, and stop the agent CLIs.
3. Install the new version and build it as for a first installation.
4. Review pending migrations before applying them:
   `node dist/index.js db-migrate --dry-run`, then `node dist/index.js db-migrate` and
   `npm run db:status`.
5. Reinstall the hooks from the new directory: `node dist/index.js hooks-install`, then check them
   with `node dist/index.js hooks-doctor`.
6. Start `npm run up` with the same environment as before and check
   `curl http://127.0.0.1:8787/health`.

To roll back, stop the runtime and restore the backup with
`pg_restore --clean --if-exists --dbname "$CODORQ_PG_URL" codorq-preupgrade.dump`.
