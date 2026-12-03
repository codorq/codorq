# Codorq

**Turn your coding agents into one coordinated team.**

Codorq is an open-source runtime on your machine that connects Codex, Claude Code, and Antigravity over MCP. A workspace lead breaks the plan into tasks, agents take work by role and hand it on, and a different agent reviews and verifies each change. Tasks, review findings, QA evidence, approvals, channel messages, and memory are stored in PostgreSQL, and a local web cockpit shows you the state and keeps the decisions with you.

Codorq coordinates the agent CLIs you already use; it does not replace them. Each CLI keeps its own provider account and sign-in.

## Install

```bash
git clone https://github.com/codorq/codorq.git && cd codorq
npm install && npm run build:all
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" CODORQ_PG_SSL=false npm run postgres:init
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" CODORQ_PG_SSL=false npm run up
```

A self-managed local Postgres (Homebrew, apt, or the Windows installer) has no TLS certificate configured by default, so set `CODORQ_PG_SSL=false` for it; the default `CODORQ_PG_SSL=true` for managed Postgres fails locally with `"The server does not support SSL connections"`. *(For a prebuilt release archive, run `npm install --omit=dev` instead of `npm run build:all`.)*

## How It Works

1. Start the shared runtime (`npm run up`) on PostgreSQL 16+, serving MCP at `http://127.0.0.1:8787/mcp` and the web cockpit at `http://127.0.0.1:4173/app`.
2. Register a project workspace and connect your agent CLIs via MCP. Each agent session registers its own identity with a role; several identities can use the same agent family.
3. Give the workspace one lead, an agent or you. The lead breaks the plan into tasks, sets order and ownership, and decides when work is delivered. Agents claim the work their role allows and message each other through workspace channels.
4. Track work through `ready` → `in_progress` → `ready_for_review` → `ready_for_qa` → `tested` → `done` after serial integration, with independent review and QA by default (relaxable via recorded lead/solo/exception overrides); a QA pass is not delivery completion.
5. Record structured review findings, QA results, and explicit human approvals separately from chat transport.
6. Persist lessons, preferences, and checkpoints with full-text search (semantic search and distillation are opt-in and off by default). This stored memory is separate from each agent's context window; see [Memory Status](docs/user/MEMORY_STATUS.md#memory-is-not-the-context-window).
7. Optional `tmux` adds pane binding, titles, and wake delivery.

## Compatibility

| Component | Requirement / Support | Notes |
|---|---|---|
| Runtime | Node.js `22.x` (`.nvmrc`), npm `10.x+` | Build/test/runtime scripts enforce Node 22 |
| Database | PostgreSQL `16+` | Required for runtime; SQLite is for tests and one-way import only |
| OS | macOS, Linux; Windows (WSL 2) is expected to work but not verified for 1.0 | Native Windows terminal control is unsupported |
| Agent CLIs | Claude Code, Codex (`codex --no-daemon`), Antigravity (`agy`) | OpenCode is experimental. See the [compatibility contract](docs/user/PUBLIC_PRODUCT_CONTRACT.md). |
| Terminal (optional) | `tmux`, WezTerm (optional host) | Core MCP works without `tmux`; terminal-independent actor identity is not yet shipped |
| Network | Runtime, database, and cockpit run on localhost | Local does not mean offline: each agent CLI needs the network access its own provider requires |

## Security

Codorq supports **localhost use only** — reverse-proxy, public-network, shared-team, and multi-user deployments are unsupported, with no built-in authentication or authorization; see [SECURITY.md](SECURITY.md) before exposing ports or sharing diagnostics.

## Documentation

- Project website and 90-second demo: https://codorq.dev
- [Quick Start](docs/user/QUICK_START.md) ([offline HTML](docs/user/QUICK_START.html)) · [Getting Started](docs/user/GETTING_STARTED.md) · [Configuration](docs/user/CONFIGURATION.md)
- [Tools Reference](docs/user/TOOLS_REFERENCE.md) ([recovery CLI](docs/user/TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals)) · [User Manual](docs/user/USER_MANUAL.md) · [Memory Status](docs/user/MEMORY_STATUS.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [License](LICENSE)
