# Codorq

**Turn your coding agents into one coordinated team.**

Codorq is an open-source runtime for orchestrating teams of coding agents on your machine. You set the goal and choose the team. A lead agent in each workspace breaks the goal into tasks and coordinates the work. Run several agents from one family or mix Codex, Claude Code, and Antigravity, choosing the model that fits each role.

A shared task graph shows what’s ready, what can run in parallel, and what depends on earlier work. Codorq routes tasks to agents with the right roles and capabilities. Shared memory preserves decisions across sessions, so you don’t have to brief every agent at every handoff. Independent review and QA show what was checked and what passed. You follow progress in the Cockpit and step in when the team needs a decision or approval.

[Watch the 90-second demo](https://codorq.dev/#run) · [See the cockpit](https://codorq.dev/#cockpit) · [Run your first task](docs/user/QUICK_START.md)

![Cockpit task board showing Calendar-date logic and tests In QA and Shipment dashboard interface In Progress](docs/assets/shipments-parallel-qa.png)

*At 0:47 in the Shipments demo, QA is checking the date logic while development continues on the dashboard interface.*

Use Codex, Claude Code, Antigravity, or experimental OpenCode support with your existing agent setup.

In the Shipments demo, a lead starts with one brief for a dashboard that flags late shipments. Two agents build in parallel, then a reviewer and a QA agent check the result.

## Install

You need Node.js 22, npm 10 or later, and a running PostgreSQL 16+ instance. The example uses a local PostgreSQL connection. Use the [Quick Start](docs/user/QUICK_START.md) to set up a workspace, connect your agents, and take a first task through review and QA.

```bash
git clone https://github.com/codorq/codorq.git && cd codorq
npm ci && npm run build:all
export CODORQ_PG_URL="postgres://<pg-user>:<pg-password>@localhost:5432/codorq"
export CODORQ_PG_SSL=false # trusted local/loopback Postgres without TLS only; keep CODORQ_PG_SSL=true for TLS-configured servers
npm run postgres:init
npm run up
```

Replace `<pg-user>:<pg-password>` with an existing PostgreSQL login that can connect to the maintenance database (`postgres`, or `template1` if your target database is `postgres`) and run migrations on the target database (`npm run postgres:init` never creates a login role; it needs `CREATEDB` only if the target database does not yet exist, otherwise pre-provision the database and grant the login permission to migrate it). Its initial maintenance check uses the `CODORQ_PG_URL` connection string directly (add URL TLS parameters such as `?sslmode=verify-full` for TLS-configured servers; `CODORQ_PG_SSL` configures `db-migrate`, `up`, and workspace CLI commands).

Codorq does not load `.env` files automatically: export the same `CODORQ_PG_URL` and `CODORQ_PG_SSL` in any second shell where you run Codorq CLI commands (such as `workspace-upsert`). If your self-managed local Postgres (Homebrew, apt, or the Windows installer) has no TLS certificate configured by default, set `CODORQ_PG_SSL=false` for it (trusted local/loopback only) — otherwise keep `CODORQ_PG_SSL=true` (verified TLS) for TLS-enabled local or managed Postgres; the default `CODORQ_PG_SSL=true` for managed Postgres fails locally against a non-TLS server with `"The server does not support SSL connections"`. Codorq 1.0 is distributed as source only.

## How It Works

1. Start the shared runtime (`npm run up`) on PostgreSQL 16+, serving MCP at `http://127.0.0.1:8787/mcp` and the web cockpit at `http://127.0.0.1:4173/app`.
2. Register a project workspace and connect your agent CLIs via MCP. Each agent session registers its own identity with a role; several identities can use the same agent family.
3. Give the workspace one lead, an agent or you. The lead breaks the plan into tasks, sets order and ownership, and decides when work is delivered. Agents claim the work their role allows and message each other through workspace channels.
4. Track work through `ready` → `in_progress` → `ready_for_review` → `ready_for_qa` → `tested` → `done` after serial integration, with independent review and QA by default (relaxable via recorded task-wide solo/override declarations, `single_active_agent`, or an explicit candidate-scoped `sodException`, never by lead role alone on the production PostgreSQL transition guard); a QA pass is not delivery completion.
5. Record structured review findings, QA results, and explicit human approvals separately from chat transport.
6. Persist lessons, preferences, and checkpoints with full-text search (semantic search and distillation are opt-in and off by default). This stored memory is separate from each agent's context window; see [Memory Status](docs/user/MEMORY_STATUS.md#memory-is-not-the-context-window).
7. Optional `tmux` adds pane binding, titles, and wake delivery.

## Compatibility

| Component | Requirement / Support | Notes |
|---|---|---|
| Runtime | Node.js `22.x` (`.nvmrc`), npm `10.x+` | Build/test/runtime scripts enforce Node 22 |
| Database | PostgreSQL `16+` | Required for runtime; SQLite is for tests and one-way import only |
| OS | macOS, Linux; Windows (WSL 2) is expected to work but not verified for 1.0 | Native Windows terminal control is unsupported |
| Agent CLIs | Claude Code, Codex (`codex --no-daemon`), Antigravity (`agy`) | OpenCode is experimental and unverified for 1.0. See the [compatibility contract](docs/user/PUBLIC_PRODUCT_CONTRACT.md). |
| Terminal (optional) | `tmux`, WezTerm (optional host) | Core MCP works without `tmux`; terminal-independent actor identity is not yet shipped |
| Network | Runtime, database, and cockpit run on localhost | Local does not mean offline: each agent CLI needs the network access its own provider requires |

## Security

Codorq supports **localhost use only** — reverse-proxy, public-network, shared-team, and multi-user deployments are unsupported, with no built-in authentication or authorization; see [SECURITY.md](SECURITY.md) before exposing ports or sharing diagnostics.

## Documentation

- Project website and 90-second demo: https://codorq.dev
- [FAQ](docs/user/FAQ.md)
- [Quick Start](docs/user/QUICK_START.md) ([offline HTML](docs/user/QUICK_START.html)) · [Getting Started](docs/user/GETTING_STARTED.md) · [Configuration](docs/user/CONFIGURATION.md)
- [Tools Reference](docs/user/TOOLS_REFERENCE.md) ([recovery CLI](docs/user/TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals)) · [User Manual](docs/user/USER_MANUAL.md) · [Memory Status](docs/user/MEMORY_STATUS.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Support & Known Issues](SUPPORT.md#known-issues) · [Changelog](CHANGELOG.md) · [License](LICENSE)

Tomaž Kolmanič presented an early version of Codorq at OTS 2026 in Maribor. The [conference paper](https://press.um.si/index.php/ump/en/catalog/book/1156/chapter/1467) is in Slovenian and includes an English abstract.

## Contact

Codorq is built and maintained by Tomaž Kolmanič. If you’re exploring Codorq for your team or would like to discuss a partnership, email [hello@codorq.dev](mailto:hello@codorq.dev) or [get in touch on LinkedIn](https://www.linkedin.com/in/tomazkolmanic/).
