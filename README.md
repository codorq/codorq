# Codorq

**Turn your coding agents into one coordinated team.**

Give a lead agent your brief and approve the plan. Your agents work in parallel, hand tasks to each other and use **shared memory** to look up decisions across sessions. You can follow each handoff in the Cockpit and step in when the team needs a decision.

[Run your first task](docs/user/QUICK_START.md) · [Watch the 90-second demo](https://codorq.dev/#demo) · [See the Cockpit](https://codorq.dev/#cockpit)

The walkthrough uses four sessions for a lead, a developer, an independent reviewer and a QA agent. You can run all four with one CLI or mix supported families.

Codorq is free and open source. It runs on your machine and connects the coding agents you already use through MCP. You keep your existing accounts, provider fees and usage limits.

**Start with one agent or run several teams.** One agent can track tasks and save decisions. Each workspace has its own plan and history. You can use one family throughout or mix Codex, Claude Code and Antigravity. OpenCode support is experimental.

**You choose who leads.** Any supported family can lead. Pick a model you trust to plan work and resolve blockers. Agents can hold several roles. A developer on one task can review another agent’s change on the next.

**Match the model to the task.** Choose from the models available in each CLI. Codorq compares task complexity with each available agent’s capability level. Among equally specialized agents that qualify, the scheduler prefers the lowest level that meets the requirement. That helps keep your most capable models available for harder work.

**Five sessions, three families, four roles.** In the Shipments demo, one Codex agent leads and another reviews. Claude Sonnet writes the date rules, Gemini builds the dashboard through Antigravity, and Claude Opus tests the reviewed commit. We gave each agent one role so you can follow the handoffs.

Already have two sessions connected to the same project? [Save a decision in one and find it in the other](docs/user/MEMORY_STATUS.md#try-a-decision-across-sessions).

![Cockpit task board showing Calendar-date logic and tests In QA and Shipment dashboard interface In Progress](docs/assets/shipments-parallel-qa.png)

*At 0:47 in the 90-second demo, QA is checking the date logic while development continues on the dashboard interface.*

## What you no longer have to track by hand

- **Who owns what?** The task graph shows owners, dependencies and blockers. Independent tasks can move in parallel.
- **Who goes next?** At check-in, agents see the work their role allows them to take. With a supported tmux setup, Codorq can prompt an idle agent to check in.
- **What did we decide?** An agent can resume from its own checkpoint and look up project decisions saved by other agents, even after the original chat ends.
- **Which commit passed?** Follow a task from a review finding to the fix and see exactly which commit QA tested. A QA pass and delivery are separate steps.
- **Where am I needed?** The Cockpit shows progress across workspaces. You can inspect blocked tasks, answer questions and record approvals.

## A Ralph-style loop for a team

[The original Ralph loop](https://ghuntley.com/ralph/) repeatedly starts a coding agent with the same instructions. Codorq applies the idea to a team. The state of each task determines who can act next. By default, one agent implements a change, a second reviews it and a third tests the exact commit the reviewer approved.

1. **The lead plans the work.** It breaks your brief into tasks, defines what counts as done and records dependencies. You approve the plan before the team starts.
2. **The scheduler matches work to agents.** It checks which tasks are ready, considers priority and matches them to available agents with the right roles and capabilities. Independent tasks can run in parallel.
3. **The lead keeps work moving.** Codorq can wake the lead when a handoff stalls or ready work runs low. It can flag a shortage before workers finish their current tasks. The lead can resolve a blocker, reassign work or prepare the next tasks from the approved plan.
4. **Review and QA feed back into the plan.** Suppose a reviewer finds that the late shipment count disagrees with the filter. The developer fixes it, the reviewer checks the new commit and QA tests that same commit. Other tasks can continue throughout.

**How far can the team go on its own?** With [automated wakes](docs/user/QUICK_START.md#6-pause-resume-and-automated-wakes) in a supported tmux setup, enough eligible agents and the necessary permissions, the team can complete a group of tasks autonomously, including local integration when authorized. If a step needs your approval, it waits. A QA pass alone never authorizes a push or release.

Terminal wakes are experimental in 1.0. You can also check in manually with `c` and follow each handoff in the Cockpit.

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

### PostgreSQL permissions and TLS

Replace `<pg-user>:<pg-password>` with an existing PostgreSQL login that can connect to the maintenance database (`postgres`, or `template1` if your target database is `postgres`) and run migrations on the target database (`npm run postgres:init` never creates a login role; it needs `CREATEDB` only if the target database does not yet exist, otherwise pre-provision the database and grant the login permission to migrate it). Its initial maintenance check uses the `CODORQ_PG_URL` connection string directly (add URL TLS parameters such as `?sslmode=verify-full` for TLS-configured servers; `CODORQ_PG_SSL` configures `db-migrate`, `up`, and workspace CLI commands).

Codorq does not load `.env` files automatically: export the same `CODORQ_PG_URL` and `CODORQ_PG_SSL` in any second shell where you run Codorq CLI commands (such as `workspace-upsert`). If your self-managed local Postgres (Homebrew, apt, or the Windows installer) has no TLS certificate configured by default, set `CODORQ_PG_SSL=false` for it (trusted local/loopback only) — otherwise keep `CODORQ_PG_SSL=true` (verified TLS) for TLS-enabled local or managed Postgres; the default `CODORQ_PG_SSL=true` for managed Postgres fails locally against a non-TLS server with `"The server does not support SSL connections"`. Codorq 1.0 is distributed as source only.

## How It Works

1. Start the shared runtime (`npm run up`) on PostgreSQL 16+, serving MCP at `http://127.0.0.1:8787/mcp` and the web cockpit at `http://127.0.0.1:4173/app`.
2. Register a project workspace and connect your agent CLIs via MCP. Each agent session registers its own identity with one or more roles; several identities can use the same agent family.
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
