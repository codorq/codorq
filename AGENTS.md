# Repository Guidelines

## Project Structure & Module Organization
- `src/` is the TypeScript source. Key domains live in `src/core/`, `src/db/`, `src/memory/`, `src/mcp/`, `src/ingest/`, `src/tasks/`, `src/benchmark/`, and `src/semantic/`.
- `src/web/` and `web/` provide the local operator UI and its frontend assets.
- `scripts/` holds hook helpers and runtime support scripts.
- `dist/` is generated build output.
- Main docs live in `README.md` and `docs/`.

## Build, Test, and Development Commands
- `npm install` installs dependencies.
- `npm run dev -- <cmd>` runs the CLI from TypeScript.
- `npm run build` builds the backend.
- `npm run build:all` builds backend and frontend together.
- `npm run web:build` builds the frontend.
- `npm run typecheck` runs TypeScript validation.
- `npm run test` runs unit tests.
- `npm run up` starts the shared local runtime.

## Coding Style & Naming Conventions
- TypeScript, ESM modules, explicit `.js` import extensions where needed.
- 2-space indentation, single quotes, no semicolons.
- `camelCase` for variables/functions, `PascalCase` for types/classes, `SCREAMING_SNAKE_CASE` for constants.
- Keep filenames lowercase and aligned with the domain structure.

## Testing Guidelines
- Use `npm run typecheck` before finishing significant changes.
- Use `npm run build:all` when backend or UI behavior changes, or run `npm run build` / `npm run web:build` separately when only one side changed.
- Add tests in `tests/` as `*.test.ts`.

## Agent Worktrees and Evidence
- For new workspace setups, prefer one permitted workspace container containing `repo/`, `worktrees/` and `evidence/`. Grant the client access to the container, including the repository's Git metadata.
- Keep existing repository layouts in place. Until a workspace container is configured, use the project-local fallback below.
- Create new isolated worktrees under `<projectRoot>/.worktrees/<agentId>/<taskId>/` so they remain inside the project's permitted filesystem root.
- Keep new validation clones, recipes and evidence under `<projectRoot>/.evidence/<agentId>/<taskId>/<runId>/`; preserve failed attempts and completed evidence through review and integration.
- Start from the current accepted canonical main commit. Shared main remains the operator/lead view; do not implement there.
- Use unique owned paths. Do not move or delete existing external worktrees or evidence while agents are active; retain their provenance and recorded paths.
- Project-local paths are a default, not proof of permission. Respect each client's actual sandbox and Git metadata permissions.

## Documentation Expectations
- Keep docs in English.
- If you change the runtime model, update the matching docs in `docs/`.
- For agent workflows, keep these files aligned:
  - `README.md`
  - `docs/user/GETTING_STARTED.md`
  - `docs/agents/AGENT_GUIDELINES.md`
  - `docs/agents/ROLE_GUIDES.md`
  - `docs/agents/MULTI_AGENT_PLAN_EXECUTION.md`
  - `docs/user/TOOLS_REFERENCE.md`
  - `docs/user/CONFIGURATION.md`

## Configuration & Security Notes
- Local data defaults to `~/.codorq`.
- Main env vars use the `CODORQ_*` prefix.
- Do not document or store secrets in memory examples.
- Channel transport is optional and should never be described as the sole source of truth.

## Runtime Model
- Codorq is no longer just a memory layer.
- Treat it as a workspace collaboration runtime with memory, tasks, review findings, QA results, channels, and a human operator UI.

## Antigravity Identity Continuity
Antigravity CLI sessions can mint a fresh session ID on each invocation. `scripts/session-channel-presence.mjs` prevents agent-ID churn by reusing the latest matching Codorq channel-state record for the `antigravity` family and carrying `warmStartFrom` across session-end cleanup. See `templates/skills/codorq-antigravity/SKILL.md` -> **Identity Continuity** for the full priority chain and operator-observable checks.
