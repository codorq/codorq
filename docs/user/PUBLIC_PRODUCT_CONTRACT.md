# Codorq 1.0 Compatibility and Support Contract

**Implemented baseline:** `codorq@1.0.0` (`package.json`, `Apache-2.0`, `"private": true`, GitHub source distribution only — no npm package publication).\
**Support scope:** See [Codorq 1.0 Support](#6-codorq-10-support).

This contract defines what Codorq supports, what is experimental or planned, what is unsupported, and what tested evidence backs each claim. Source-only unit/integration tests do not establish installed-client compatibility.

---

## 1. Audience and Scope

Codorq is a local runtime that coordinates existing coding agent CLIs for one developer on one host. A workspace lead plans the work, agents take tasks by role and hand them on, and review and QA are independent by default. It provides durable tasks, explicit human approvals, and shared memory stored in PostgreSQL and served over MCP and a local web cockpit. The agent CLIs remain separate products with their own provider accounts.

Out of scope for 1.0: multi-tenant hosted deployments, multi-host fleet orchestration, unauthenticated remote exposure, and vendor-specific SLA guarantees.

---

## 2. Runtime, Platform, and Storage Baseline

| Component | 1.0 Contract | Status | Source / Evidence |
|---|---|---|---|
| **Node.js** | `>=22 <23` (Node 22 LTS) | **Stable (Required)** | `package.json` (`engines.node`), `.nvmrc`, `scripts/ensure-node-version.mjs`, `.github/workflows/ci.yml` |
| **PostgreSQL** | PostgreSQL 16+ (`CODORQ_DB_ENGINE=postgres`) | **Stable (Required for runtime)** | `src/config.ts` refuses SQLite at runtime |
| **SQLite** | Test & one-way import only | **Unsupported for live runtime** | `CODORQ_DB_ENGINE=sqlite` accepted only when `NODE_ENV=test` |
| **macOS** | Local host runtime + optional `tmux` | **Supported** | Live wake canary (`scripts/wake-canary.mjs`, macOS + `tmux`) |
| **Linux** | Local host runtime + optional `tmux` | **Supported** | CI on `ubuntu-latest` (`.github/workflows/ci.yml`) |
| **Windows** | Run Codorq inside WSL 2 (a Linux environment) | **Expected to work; not verified for 1.0** | Uses the Linux runtime path inside WSL 2; no 1.0 candidate has been run there |
| **Windows (native `cmd`/PowerShell)** | Terminal control, Unix-socket delivery, pane wakes, and restart recovery | **Unsupported** | Unsupported platform mode |
| **Network** | Runtime, database, and Cockpit run on localhost. Each agent CLI needs the network access its own provider requires | **Local, not offline** | Loopback binding in [SECURITY.md](../../SECURITY.md); agent CLI sign-in is checked by Preflight and is not provided by Codorq |

---

## 3. APIs, Tool Profiles, and Configuration Stability

### Stable (1.0 Core)

- **MCP transports & runtime entrypoints:** `codorq mcp` (stdio), `codorq mcp-http` (streamable HTTP), `codorq up` (channel server, MCP HTTP, scheduler, and local Web Cockpit), `codorq db-migrate` (including `--dry-run`), and `codorq db-status`.
- **MCP tool profiles (`TOOL_CONTRACT_VERSION = '2026-10-15'`, `src/mcp/tool-profiles.ts`):**
  - `legacy-full` (default): serves the complete existing tool manifest unchanged.
  - `core` (opt-in via `?profile=core` or `codorq mcp --profile core`, 26 tools): `workspace_bootstrap`, `workspace_my_work`, `agent_brief_get`, `role_brief_get`, `agent_update`, `identity_adopt`, `session_start`, `session_heartbeat`, `agent_checkpoint_get`, `context_directive_protocol`, `capture_checkpoint`, `memory_post_status`, `context_lifecycle_resolve`, `task_get`, `task_update`, `task_activity_ping`, `task_transition`, `review_finding_create`, `review_finding_list`, `review_finding_update`, `qa_result_add`, `qa_result_list`, `channel_read`, `channel_post`, `summary_task_brief_get`, `codorq_capabilities`.
  - Role/domain opt-in profiles (`identity`, `worker`, `reviewer`, `qa`, `lead`, `memory`, `task-authoring`, `release`): serve `core` plus their domain tools. Profiles filter `tools/list` discovery only; handler authorization, role checks, and separation-of-duties rules remain enforced on every call.
- **Common configuration ([Configuration Reference](CONFIGURATION.md#common)):**
  - The 24 common environment variables covering `CODORQ_DIR`, `CODORQ_NAMESPACE`, `CODORQ_TMUX_BIN`, `CODORQ_DB_ENGINE`, `CODORQ_PG_*` (`URL`, `HOST`, `PORT`, `USER`, `PASSWORD`, `DATABASE`, `SSL`, `SSL_REJECT_UNAUTHORIZED`), `CODORQ_SETUP_PORT`, `CODORQ_OPERATOR_TOKEN_HASH`, `CODORQ_NOTIFY_BACKENDS`, `CODORQ_WORKSPACE_ID`, `CODORQ_AGENT_ID`, `CODORQ_AGENT_FAMILY`, `CODORQ_PROFILE`, `CODORQ_POLICY`, `CODORQ_SENSITIVITY`, `CODORQ_RETENTION_POLICY`, `CODORQ_TTL_DAYS`, and `CODORQ_REDACT`.
  - **Advanced** variables listed in [Configuration Reference](CONFIGURATION.md#advanced) retain their current aliases and precedence (`CODORQ_PG_URL` over discrete `CODORQ_PG_*` fields; explicit process env only, no `.env` auto-loading).
- **Task & review/QA invariants:** On the production PostgreSQL transition guard (`validateTaskExecutionActorAsync`), QA result writer (`validateQaResultActorAsync`), and delivery acceptance guard (`applyDeliveryWrite`), implementer-as-review, implementer-as-QA, and reviewer-as-QA are enforced across all actors including leads (no general lead-role exemption at review/QA stage entry; the synchronous SQLite test path retains a lead check on `implementer_review`/`reviewer_qa`, and `ready_for_qa` fallback checks retain `!isLead` for a review claimed by another actor). Progression is relaxed only by: (1) recorded task-wide declarations (`workflowMode`/`executionMode: "solo"`, `soloMode`, `single_active_agent`, or `allowSodRelaxation`/`sodOverride` — a reason is expected, though the guard also accepts bare `routing.allowSodRelaxation: true`), which are not actor/stage/commit-bound or authority-verified on ordinary transports and record `routing.allowSodRelaxation` + `routing.sodRelaxationReason` on the task; or (2) an authority-verified, candidate-scoped `metadata.routing.sodException` (authorized by a verified operator or active current workspace lead for the named actor, task, workspace, queued stage, and `evidence.commit`), which stamps `independent: false` on `reviewedCandidate`/`acceptedCandidate` and `"SoD exception used (not independent)"` on QA result notes. Lead-only `tested -> done` closure for Git work requires a valid `deliveryReceipt` (a `non_git` task closes on an accepted `nonGitResultRef` without a delivery receipt) and is separate from stage independence. Approvals remain separate recorded decisions (`approval_create` / `approval_resolve`).

### Experimental

- **Semantic search & memory distillation (`CODORQ_SEMANTIC_*`, `CODORQ_DISTILL_*`, `CODORQ_DREAMING_*`):** Opt-in and disabled by default. Use `node dist/index.js distill-run` for [manual CLI distillation](CONFIGURATION.md#memory-distillation-manual-opt-in). Enable distillation in configuration (for example, set `CODORQ_DISTILL_ENABLED=true`) or pass `--force` for that run. Codorq does not schedule it. Settings and behavior may change in minor releases.
- **Optional terminal-adapter automation (`tmux`, WezTerm titles, `CODORQ_OPENCODE_*`):** Version-bounded to vendor TUI layouts. A vendor TUI change must not disable core MCP/PostgreSQL state, and terminal wake/composer checks remain subject to vendor CLI formatting changes.

### Planned (Not Shipped in This Baseline) and Core-Auth Rollback Guard

- **Optional-terminal identity is a target, not a shipped feature:** Today an agent's identity is proven through its pane, so the actor guarantee still leans on a terminal. The CLI lists disabled entrypoints `core-credential` (issue, revoke and claim recovery), `core-host` (installation maintenance), and `core-adapter` (the stdio adapter for one issued credential), but in this build each refuses with `credential_feature_incomplete` before reading its descriptor, any private file, or the database.
- **Active `core-auth` rollback protection (`<data dir>/core-auth/reader.json`):** Every ordinary database open (`MemoryDb`, so `mcp`, `mcp-http`, `up`, `web`, `db-migrate`, `db-status`, and the other commands built on it) first checks `<data dir>/core-auth/reader.json`. Without that marker nothing changes. With a marker this build cannot honor (credentials required, a newer minimum reader, an unsafe or unreadable file, or a coexistence marker without a valid active host fence), the open refuses with `credential_feature_incomplete` before any database file or connection exists. This does not constrain older executables that never read the marker, and does not cover `migrate_sqlite_to_postgres`, a web server started with an already-open database injected by its caller, or PostgreSQL setup. Stop the service rather than rolling an installation that carries a marker back to an unguarded build. `up` additionally checks the marker after opening its database and before starting the channel server, Cockpit, or MCP listener, refusing any marker (including a valid coexistence marker) with `credential_feature_incomplete` (or `policy_denied` for an unreadable marker) and starting no listener. Standalone `mcp` (stdio) and `mcp-http` refuse any marker the same way at startup and on every message or request if a marker appears while they run.
- **Scheduled autonomous memory distillation:** Not wired; manual trigger only.

### Unsupported Modes

- Node.js outside `>=22 <23`.
- Running the runtime server on SQLite.
- Native Windows (`cmd`/PowerShell) terminal control, Unix-socket delivery, and pane wakes.
- Hosted multi-tenant service or unauthenticated network-exposed MCP/Cockpit endpoints.
- Unverified third-party agent CLIs.

### Claims Public Documentation Must Not Make

- Terminal-independent identity is available or shipped.
- Tool profiles or guidance changes save 40% of provider tokens (no token-saving benchmark is established).
- Memory distillation is automatic, or semantic search/memory is universally captured and retrieved without limits.
- Codorq works on unlisted agent clients, or carries a blanket cross-vendor support guarantee.

---

## 4. Compatibility and Deprecation Window

- **Distribution:** GitHub source only (`"private": true` in `package.json`; no npm package).
- **1.x Compatibility:** Common environment variables, `core` / `legacy-full` MCP tool names and schemas, and PostgreSQL schema migrations (`codorq db-migrate`) preserve backward compatibility across `1.x` minor releases.
- **Deprecation Policy:** Breaking changes to stable Common configuration or `core` MCP contracts require a major version bump or a prior minor-release deprecation notice in [CHANGELOG.md](../../CHANGELOG.md). **Experimental** variables and internal/advanced tuning knobs may change or be removed in minor releases with changelog notice.

---

## 5. Tested Client and Platform Evidence

Claims below distinguish **source/CI verification** from **installed-client evidence**. Missing installed-client fields remain explicitly marked unavailable.

| Client / Surface | Tier | Observed Evidence | Limitations / Unavailable Evidence |
|---|---|---|---|
| **CI (`ubuntu-latest`, Node 22)** | Baseline | `.github/workflows/ci.yml`: `typecheck` (`tsc` x3), `build:all`, `test:pure`, unit/integration suites | Linux CI container only; does not test installed proprietary agent CLIs |
| **Claude Code (`claude`)** | Tier 1 (Primary) | Isolated live wake-canary PASS (`scripts/wake-canary.mjs`, macOS + tmux): routine wake verified and seeded task claimed | Exact installed CLI semver string and formal `check:deployment` (`CODORQ_ONBOARDING_REPORT`) JSON not yet recorded |
| **Codex CLI (`codex`)** | Tier 1 (Primary) | Isolated live wake-canary PASS (`scripts/wake-canary.mjs`, macOS + tmux): routine wake inserted and seeded task claimed | Exact installed CLI semver string and formal `check:deployment` (`CODORQ_ONBOARDING_REPORT`) JSON not yet recorded |
| **Antigravity (`agy`)** | Supported (MCP and native hooks) | Isolated live wake-canary PASS (`scripts/wake-canary.mjs`, macOS + tmux): routine wake inserted and seeded task claimed | Narrower lifecycle/hook surface; exact CLI version and formal `check:deployment` JSON not yet recorded |
| **OpenCode (`opencode`)** | Experimental / Unverified live | Source/stub adapter tests (`tests/opencode-terminal-adapter.test.ts`) pass | **No live installed-client canary or `check:deployment` evidence**; installed compatibility is unverified |

### Context lifecycle by family

Stored memory and checkpoints work the same for every family. Driving a client's own compact or clear command does not. The default mode is `advisory` for all families: Codorq asks the agent to checkpoint and leaves the command to the operator. In the opt-in `automatic` mode the runtime runs only these commands, and only after the agent has acknowledged the request with a written checkpoint:

| Family | Automatic commands |
|---|---|
| **Claude Code** | `/compact` and `/clear` |
| **Codex** | `/compact` only |
| **Antigravity** | None |
| **OpenCode** | None |

See the [context lifecycle policy](CONFIGURATION.md#context-lifecycle-policy-workspacemetadatacontextpolicy) and [Memory is not the context window](MEMORY_STATUS.md#memory-is-not-the-context-window).

To produce a complete deployment onboarding report for a release candidate, run `CODORQ_ONBOARDING_REPORT=/path/to/report.json npm run check:deployment` per [Preflight Smoke Matrix](PREFLIGHT_SMOKE_MATRIX.md#installed-client-onboarding-report-deployment-requirement).

---

## 6. Codorq 1.0 Support

- **Supported / Best-Effort Community Issues:** Core MCP + PostgreSQL 16+ + Node 22 on macOS and Linux with **Claude Code**, **Codex CLI**, and **Antigravity** as supported client families within the scope in Section 5.
- **Expected to Work, Not Verified for 1.0:** Windows inside WSL 2, which uses the Linux runtime path. Reports are welcome; no 1.0 candidate has been run there.
- **Experimental (No Support Guarantee):** **OpenCode** integration, `tmux`/WezTerm TUI wake automation, semantic search, and manual memory distillation.
- **Unsupported:** Native Windows terminal control, live SQLite runtime, Node versions outside `22.x`, and hosted multi-tenant deployments.
- **Security Reporting:** Report vulnerabilities privately per [SECURITY.md](../../SECURITY.md).

---

## 7. Canonical Reading Paths

- **Getting Started:** [README](../../README.md), [Getting Started](GETTING_STARTED.md), [User Manual](USER_MANUAL.md), [Memory Status](MEMORY_STATUS.md)
- **Contracts & Operations:** [Architecture](../architecture/ARCHITECTURE.md), [Storage Boundary](../architecture/STORAGE_BOUNDARY.md), [Tools Reference](TOOLS_REFERENCE.md), [Configuration Reference](CONFIGURATION.md), [Agent Guidelines](../agents/AGENT_GUIDELINES.md), [Role Guides](../agents/ROLE_GUIDES.md)
