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

| Client | Documented CLI Settings & Evidence | Notes |
|---|---|---|
| **Claude Code** (`claude`) | Compaction settings and `/autocompact` flow checked on `2.1.334` ([Client automatic compaction](docs/user/CONFIGURATION.md#client-automatic-compaction)); isolated wake canary PASS on macOS + `tmux` (exact CLI semver not recorded in canary, see [PUBLIC_PRODUCT_CONTRACT.md](docs/user/PUBLIC_PRODUCT_CONTRACT.md#5-tested-client-and-platform-evidence)) | MCP + hooks (`CODORQ_AGENT_ROLES=... claude`). |
| **Codex CLI** (`codex`) | Compaction setting (`model_auto_compact_token_limit`) checked on `0.173.0` ([Client automatic compaction](docs/user/CONFIGURATION.md#client-automatic-compaction)); isolated wake canary PASS on macOS + `tmux` (exact CLI semver not recorded in canary) | MCP + notify hook (`codex --no-daemon` for manual panes). |
| **Antigravity** (`agy`) | Compaction override (`AGY_CLI_AUTO_COMPACT_OVERRIDE`) checked on `1.5.22` ([Client automatic compaction](docs/user/CONFIGURATION.md#client-automatic-compaction)); isolated wake canary PASS on macOS + `tmux` (exact CLI semver not recorded in canary) | Supported with Codorq MCP and native hooks. See the [compatibility contract](docs/user/PUBLIC_PRODUCT_CONTRACT.md) for tested scope. |
| **OpenCode** (`opencode`) | Experimental (source/stub adapter tests only) | Use the native TUI with Codorq MCP. Installed-client validation is pending. |

Provider CLI updates can affect integrations; compatibility notes are updated with subsequent Codorq releases. No SLA or compatibility guarantee is provided for untested CLI versions.

## Known Issues

- **Deferred automatic `/compact` in Codex and Claude Code** (*planned target: 1.0.1*, no promised release date):
  - **Symptom:** When opt-in `automatic` context lifecycle mode is enabled, an automatic `/compact` cycle in Codex or Claude Code can remain deferred (for example when pre-write freshness, busy-pane, or operator-draft guards defer terminal delivery, or when a cycle awaits operator action).
  - **Checkpoint persistence:** Your agent's structured checkpoint remains persisted in Codorq durable state and is not lost.
  - **Workaround:** In **Cockpit → Admin → Context policy → Open lifecycle cycles**, confirm the matching `/compact` cycle has a written checkpoint and is `ready`. If checkpoint evidence is missing, use the cycle’s recovery action first. Once the cycle is ready and its bound pane is idle with an empty prompt, run `/compact` there. Verify the reset before marking the cycle complete.

## Before Asking for Help

1. Check [Known Issues](#known-issues) above before opening a new bug report.
2. Run diagnostics from a built checkout:
   ```bash
   node dist/index.js diagnostics
   ```
3. Check [docs/user/QUICK_START.md](docs/user/QUICK_START.md) and [docs/user/GETTING_STARTED.md](docs/user/GETTING_STARTED.md) for setup and recovery steps.
4. Check [docs/user/CONFIGURATION.md](docs/user/CONFIGURATION.md) for environment variables and PostgreSQL TLS settings (`CODORQ_PG_SSL=false` for local non-TLS Postgres).

## How to Ask for Help

- **Bugs, compatibility issues, and docs gaps:** Open an issue in `https://github.com/codorq/codorq/issues` using the provided issue templates. Include your **Codorq version/commit, agent CLI name and version, and OS**.
- **Security vulnerabilities:** Do **not** open a public issue. Follow [SECURITY.md](SECURITY.md) to use GitHub private vulnerability reporting.

Remove any secrets, tokens, or private paths before attaching logs or diagnostics output to an issue.
