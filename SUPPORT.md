# Support

Codorq is a local-first collaboration runtime for one developer running multiple coding agents on a single host.

## Supported Environment

| Component | Requirement / Support Status | Notes |
|---|---|---|
| Node.js | `22.x` (pinned in `.nvmrc`) | Runtime, test, and build scripts fail early on other majors |
| npm | `10.x` or newer | Required for install and workspace scripts |
| PostgreSQL | `16+` | Required for every runtime session; SQLite is for automated tests and one-way import only |
| OS | macOS, Linux; Windows (WSL 2) is expected to work but not verified for 1.0 | Native Windows terminal control (tmux/Unix-socket wakes) is unsupported |
| Terminal (optional) | `tmux`, WezTerm (optional host) | Required for pane binding, title sync, and wake delivery; core MCP-only work runs without tmux, though actor identity still relies on pane evidence |

## Agent CLI Compatibility

- **Claude Code** (`claude`) — MCP + hooks (`CODORQ_AGENT_ROLES=... claude`).
- **Codex** (`codex`) — MCP + notify hook (`codex --no-daemon` for manual panes).
- **Antigravity** (`agy`) — Supported with Codorq MCP and native hooks. See the [compatibility contract](docs/user/PUBLIC_PRODUCT_CONTRACT.md) for tested scope.
- **OpenCode** — Experimental. Use the native TUI with Codorq MCP. The linear terminal adapter is optional. Installed-client validation is pending.

## Before Asking for Help

1. Run diagnostics from a built checkout:
   ```bash
   node dist/index.js diagnostics
   ```
2. Check [docs/user/QUICK_START.md](docs/user/QUICK_START.md) and [docs/user/GETTING_STARTED.md](docs/user/GETTING_STARTED.md) for setup and recovery steps.
3. Check [docs/user/CONFIGURATION.md](docs/user/CONFIGURATION.md) for environment variables and PostgreSQL TLS settings (`CODORQ_PG_SSL=false` for local non-TLS Postgres).

## How to Ask for Help

- **Bugs, compatibility issues, and docs gaps:** Open an issue in `https://github.com/codorq/codorq/issues` using the provided issue templates.
- **Security vulnerabilities:** Do **not** open a public issue. Follow [SECURITY.md](SECURITY.md) to use GitHub private vulnerability reporting.

Remove any secrets, tokens, or private paths before attaching logs or diagnostics output to an issue.
