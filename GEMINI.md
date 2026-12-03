# GEMINI.md - codorq

## Project Overview
`codorq` is a local-first workspace collaboration runtime for coding agents (`claude`, `codex`, `antigravity`, and `opencode`) exposed via the Model Context Protocol (MCP) and a local web cockpit. It provides a structured way to persist sessions, messages, memory, tasks, findings, QA results, briefs, approvals, and workflow state.

### Key Technologies
- **Runtime:** Node.js `22.x` (`>=22 <23`, pinned in `.nvmrc`, enforced by `scripts/ensure-node-version.mjs`)
- **Language:** TypeScript (ESM)
- **Database:** PostgreSQL `16+` required for runtime (`CODORQ_DB_ENGINE=postgres`); SQLite (`better-sqlite3`) is accepted only for automated tests and one-way import.
- **Protocol:** Model Context Protocol (MCP) SDK.
- **Build/Dev:** `tsup` for bundling, `vite` for the web cockpit, `tsx` for development execution, `commander` for CLI.

### Architecture
- **CLI Layer:** User-facing commands and ingest/hook adapters.
- **Core Service Layer:** Orchestrates persistence, search, and TaskGraph logic.
- **Storage Layer:**
  - PostgreSQL `16+`: shared durable runtime state (tasks, findings, QA results, approvals, agents, memory).
  - `~/.codorq/`: local runtime directory for config, Markdown memory (`~/.codorq/memory/*.md`), append-only event logs (`~/.codorq/events/*.jsonl`), snapshots, and logs.
- **MCP Layer:** Exposes tools for search, context retrieval, and task/review/QA management.
- **Semantic Layer:** Semantic search is off by default. When enabled, it can use a local embedding model, a configured HTTP provider, or an external command. Codorq passes the text to be embedded to the selected provider. See [Semantic Search](docs/user/CONFIGURATION.md#semantic-search).

---

## Building and Running

### Key Commands
- `npm ci`: Install pinned dependencies.
- `npm run build`: Build the backend (output to `dist/`).
- `npm run build:all`: Build both backend and web cockpit frontend (`web/dist/`).
- `npm run typecheck`: Run TypeScript type checking.
- `npm run test`: Run the test suite.
- `npm run dev -- <cmd>`: Run CLI commands in development mode.
- `npm run postgres:init`: Initialize PostgreSQL schema.
- `npm run up`: Start the shared local runtime (MCP HTTP at `http://127.0.0.1:8787/mcp`, channel server, scheduler, web cockpit at `http://127.0.0.1:4173/app`).
- `node dist/index.js mcp`: Start a standalone stdio MCP server (legacy/isolated stdio use only; normal multi-agent setups use the shared `npm run up` HTTP endpoint).

### Initial Setup (Shared Runtime)
1. Install and build: `npm ci && npm run build:all`
2. Export PostgreSQL settings (replace `<pg-user>:<pg-password>` with an existing PostgreSQL login that can connect to the maintenance DB and migrate the target DB; `CODORQ_PG_SSL=false` only for trusted local/loopback Postgres without TLS; keep `CODORQ_PG_SSL=true` elsewhere, and re-export in any second CLI shell): `export CODORQ_PG_URL="postgres://<pg-user>:<pg-password>@localhost:5432/codorq" CODORQ_PG_SSL=false`
3. Initialize PostgreSQL and start the shared runtime: `npm run postgres:init && npm run up`
4. Configure Antigravity to use the shared HTTP MCP endpoint (`http://127.0.0.1:8787/mcp`), hooks, and skills: `npm run dev -- agent-setup --agent antigravity` (see `docs/user/QUICK_START.md`).

---

## Development Conventions

### Coding Style & Standards
- **Strict Typing:** Always use TypeScript and ensure `npm run typecheck` passes.
- **Zod Validation:** All MCP tool inputs and configuration schemas must be validated using `zod`.
- **Local-First:** Keep core workflows available without external APIs. External providers are opt-in, and their data handling depends on the selected provider.
- **Namespacing:** All writes and reads should respect the `CODORQ_NAMESPACE` (default: `work`).
- **Sensitivity & Policy:** Respect memory sensitivity levels (`public`, `private`, `confidential`) and retrieval policies (`strict`, `default`, `wide`) in all search logic.

### Testing
- Tests are located in the `tests/` directory.
- Use `npm run test` to execute them.
- Ensure new features include corresponding test cases, especially for database interactions and MCP tool handlers.

### Task Management
- Use the **TaskGraph** (via `task_*` tools) to coordinate multi-step work across sessions or agents.
- **Identity & Recovery:** Follow the family procedure in `templates/skills/codorq-antigravity/SKILL.md` and `templates/skills/codorq/RECIPIENT_GUIDE.md`.
  - **Fresh registration (no pane-bound identity):** call `agent_register` (passing `CODORQ_SESSION_ID` only as an optional env hint when set; never invent a session ID or register a duplicate identity). In tmux, run `node <serving-runtime-root>/dist/index.js terminal-evidence` from your own client tool shell, call `session_start` on the original registration transport with the **returned registration `sessionId`** and discovered `primaryPaneId`, then call `workspace_my_work`. Without tmux (non-terminal MCP), registration on the original connection is MCP-only with no pane binding or automated wakes, and an existing no-tmux identity has no proof-based recovery after a transport reconnect.
  - **Reconnect / recovery (existing identity):** run `identity-proof-mint` from your own bound pane (`$TMUX_PANE`, never literal `${TMUX_PANE}`) and exact recorded runtime session, then pass the single-use proof to `identity_adopt` (or `identityProof` on `workspace_my_work`). Env hints or IDs alone do not prove process ownership or guarantee automatic session/task reclamation.
- **Role Discipline (Gemini-Specific)**:
  - **NEVER** register with the `lead` role during recovery unless explicitly instructed by the operator.
  - **NEVER** call `workspace_claim_lead` autonomously.
  - **Audit Integrity**: Always provide `actorAgentId` in `workspace_claim_lead` and `workspace_clear_lead`. If the tool fails because of missing actor, ensure `session_start` was called first for the current MCP session.
- Task lists are namespace-qualified.
- **Tagging:** Use tags like `bug`, `feature`, `urgent` in `task_create` or `task_update` for categorization.
- **Plan & Track:** Agents should analyze requests, create a task list, track progress, and archive 100% completed lists by exporting the final status to `lessons` or `repo` markdown memory.
- **Live Presence:** Use MCP `session_start` / `session_heartbeat` (and optional `channel-register` / `channel-heartbeat`) to maintain registered workspace identity and TTL liveness; reserve `agent_register` for genuinely fresh panes or explicit `identity_continuity_unrecoverable`.
- **Durability Rule:** Channel is real-time transport only; final state must still be persisted with `task_update`, `review_finding_*`, `qa_result_add`, and `memory_post_status`.
- **Session Bootstrap:** Skip `workspace_bootstrap` on routine onboarding/check-in (`codorq-mcp`); use `workspace_my_work` for check-ins and `workspace_brief_get` / `role_brief_get` / `agent_brief_get` for compact briefs, reserving `workspace_bootstrap` for initial setup or full resync.
- **Promotion:** Use `memory-promote` to move validated daily insights into curated long-term `MEMORY.md`.

### Safety & Security
- **Redaction:** Sensitive tokens (passwords, keys) are redacted by default (`CODORQ_REDACT=true`). Ensure new message types follow this pattern.
- **Path Traversal:** Always validate and sanitize file paths when reading/writing Markdown memory.
- **Audit Trail:** All significant read/write operations must be logged to the daily event log.

---

## Key Files & Directories
- `src/index.ts`: CLI entry point and command registrations.
- `src/mcp/server.ts`: MCP tool definitions and handlers.
- `src/core/service.ts`: Central business logic (the "Onion Architecture" Domain/Application layer).
- `src/db/`: PostgreSQL runtime database adapter, schema, migrations, and SQLite test/import support.
- `src/memory/`: Logic for scopes, sensitivity, policies, and file watchers.
- `src/channel/socket.ts`: Local Unix-socket pub/sub + agent presence registration.
- `src/tasks/`: TaskGraph persistence and dependency management.
- `docs/`: In-depth documentation on configuration and tools.
- `scripts/`: Integration hooks and semantic embedding utilities.
