# CLAUDE.md

This file provides Claude Code guidance for working in the Codorq repository.

## What This Project Is

Codorq is a local-first collaboration runtime for coding agents and humans.
It combines:
- workspace coordination
- durable memory
- task orchestration
- review findings
- QA results
- live channel transport
- local web UI

Do not think of this repo as “memory only”.

## Build and Run

- `npm run build` builds the backend
- `npm run web:build` builds the frontend
- `npm run dev -- <cmd>` runs CLI commands from source
- `npm run typecheck` runs TypeScript validation
- `npm run test` runs tests
- `npm run mcp:http` starts shared MCP HTTP
- `npm run up` starts the shared runtime stack

## Important Docs

Read these when working on behavior or product shape:
- `README.md`
- `docs/user/GETTING_STARTED.md`
- `docs/agents/AGENT_GUIDELINES.md`
- `docs/agents/ROLE_GUIDES.md`
- `docs/agents/MULTI_AGENT_PLAN_EXECUTION.md`
- `docs/user/TOOLS_REFERENCE.md`
- `docs/user/CONFIGURATION.md`
- [Architecture and Runtime Design](ARCHITECTURE_AND_RUNTIME_DESIGN.md) for the high-level system map.

## Code Style

- 2-space indentation
- single quotes
- no semicolons
- ESM imports with explicit `.js` extensions where required
- validate tool inputs with Zod schemas

## Key Runtime Concepts

- `workspace`: one scope, one or more filesystem paths
- `agent instance`: one active participant in a workspace
- `lead`: the coordinating agent or human
- `task`: execution unit with workflow status and metadata
- `review finding`: structured review output
- `qa result`: structured verification output

## Testing Expectations

When behavior changes, prefer to run:
- `npm run typecheck`
- `npm run build`
- `npm run web:build` when UI changed

## Documentation Expectations

Keep docs in English and aligned with the implemented model.
If you change workflow or tool behavior, update the relevant docs in the same change.

`CHANGELOG.md` uses daily date sections: add your entry as a bullet under today's `## YYYY-MM-DD` heading at the top of the file, creating that heading if it does not exist yet. Headings run newest-first, and the first `## ` heading in the file must always be a date heading (the `## [x.y.z] - date` release sections at the bottom are the only exception). Do not prepend undated bullets; `tests/changelog-format.test.ts` enforces this.

## Gotchas

- Node `22.x` (`>=22 <23`, pinned in `.nvmrc`) is required; `scripts/ensure-node-version.mjs` refuses other majors.
- PostgreSQL `16+` is required for runtime; SQLite (`better-sqlite3`) is accepted only for automated tests and one-way import.
- Namespace still scopes reads and writes.
- Channel transport is not the source of truth; Codorq state is.

## Durable Writeback

- If you write something into Claude memory or local Claude guidance that should survive the current session or help another agent/operator, you MUST also persist it into Codorq.
- Do not leave durable project truth only in Claude-specific memory.
- Use `memory_upsert` for stable rules and preferences.
- Use `save_lesson` for decisions, lessons, and recurring failure patterns.
- Use `memory_post_status`, tasks, findings, or QA results for active execution state and handovers.
