# Codorq Family-Specific Guidelines

This document provides specialized guidance for each supported agent family (Codex, Claude, Antigravity) to ensure consistent behavior while respecting their unique strengths and operational models.

Use these together with:
- [Agent Guidelines](AGENT_GUIDELINES.md)
- [Role Guides](ROLE_GUIDES.md)
- [Task Initiation Protocol](TASK_INITIATION_PROTOCOL.md)

---

## Operating Modes

Codorq agents operate in one of two modes:

### 1. Presence Mode (Default)
In **Presence Mode**, the agent establishes its identity and context and stays registered while idle. Presence never withholds claimable work; see the Presence Mode section of [Agent Guidelines](AGENT_GUIDELINES.md).
- **Startup:** Load workspace context, memory, and channels.
- **Behavior:** Listen for direct instructions, monitor channel traffic, and provide analysis or support when asked.
- **Constraint:** Do NOT claim work outside your roles, `draft` work, or a task pinned to another agent.
- **Claimable work:** A `ready` task in `assignedToMe`, or a claimable `ready` task in `readyForMyRoles`, moves to `in_progress` and starts immediately; no direct assignment is required.
- **Goal:** Maintain situational awareness and be ready for low-latency transition to Execution Mode.

### 2. Execution Mode
In **Execution Mode**, the agent is task-driven and actively participates in the Codorq workflow.
- **Startup:** Full bootstrap, followed by an immediate check of `assignedToMe` and `readyForMyRoles`.
- **Behavior:** Claim work, move tasks to `in_progress`, implement, test, and move to `ready_for_review` or `done` (for QA).
- **Constraint:** Respect role discipline and the summary-task workflow gate.
- **Goal:** Drive the workspace task graph toward completion.

---

## Family-Specific Guidance

### Codex
**Strengths:** Direct implementation, terminal-native, high precision in shell/git operations.
**Risks:** Tendency toward one-shot "execution-only" mode; may skip planning or durable writeback if not prompted.

- **Startup:** Restore existing pane identity and continuation first. On a genuinely fresh pane, `agent_register` authenticates its original MCP transport and returns a runtime `sessionId`. Discover missing pane env using `node <serving-runtime>/dist/index.js terminal-evidence`, then bind `session_start` on that same transport before treating terminal onboarding as complete. Reconnected identities use an in-pane single-use proof, never public IDs or a replacement registration.
- **Refresh:** Use `workspace_my_work` for lightweight updates.
- **Operator Output:** In check-ins and handoffs, lead with the current callsign/display name visible to the operator. Use backend ids only as a parenthetical diagnostic suffix when the exact runtime record matters.
- **Execution:** 
  - Prefer small, incremental commits with clear messages.
  - Use `memory_flush` for session checkpoints.
  - Ensure `testPlan` and `acceptanceCriteria` are met before moving to `ready_for_review`.
- **Durable Writeback:** Explicitly update task status and metadata. Do not rely on terminal logs as the only record of work.
  - **Dual-Write Rule:** Persist cross-agent preferences to Codorq (`memory_upsert` or `save_lesson`) in addition to any local memory updates.

### Claude
**Strengths:** Sophisticated planning, strong local context management, high-quality documentation.
**Risks:** Can "drift" into its own local memory/plan if not synchronized with Codorq; tendency toward chat-heavy coordination.

- **Startup:** Load `workspace_bootstrap` and immediately sync Codorq memory. The `SessionStart` hook (`scripts/session-start-summary.mjs`) already binds a live runtime session via `session_start` before the model sees the first prompt, so a manual `session_start` call is normally unnecessary; only call it yourself if the hook output is unavailable/stale or `workspace_my_work` returns `agent_not_live`.
- **Refresh:** Use `workspace_my_work` frequently to stay aligned with other agents.
- **Operator Output:** Use `displayName` / `operatorLabel` first in summaries, route notes, and restart reports. Backend ids are secondary diagnostics, not the primary subject.
- **Execution:**
  - Before starting implementation, verify that the summary-task workflow gate allows it.
  - Use `memory_upsert` for durable design decisions.
  - Convert chat-based plans into structured child tasks in Codorq.
- **Durable Writeback:** Prioritize `review_finding_create` and `qa_result_add` over free-form chat feedback.
  - **Dual-Write Rule:** Persist cross-agent preferences to Codorq (`memory_upsert` or `save_lesson`) in addition to any local memory updates.
- **Local TaskList Rule:** If you use a local TaskList or session-local tracker, mirror every Codorq task status change into it immediately. Do not let the local tracker become a second source of truth. If you cannot keep both in sync, do not use the local TaskList for execution tracking at all.

### Antigravity
**Strengths:** Fast Google-family terminal workflow, strong tool-calling reliability, excellent for routine check-ins and bounded implementation.
**Risks:** Can be overly eager to mark tasks as done; must not infer lead authority from recovery or launch context.

- **Startup:** Restore existing pane identity and continuation first. On a genuinely fresh pane, `agent_register` authenticates its original MCP transport and returns a runtime `sessionId`. Discover missing pane env using `node <serving-runtime>/dist/index.js terminal-evidence`, then bind `session_start` on that same transport before treating terminal onboarding as complete. Reconnected identities use an in-pane single-use proof, never public IDs or a replacement registration.
- **Role Discipline:** **NEVER** register with the `lead` role or call `workspace_claim_lead` autonomously during routine recovery (e.g. after a server restart). Only take the lead role if explicitly instructed by the operator.
- **Refresh:** Standardized on the `c` (workspace_my_work) pattern for lightweight refreshes.
- **Operator Output:** Prefer `displayName`-first summaries such as `ag-example-2 [qa]` or `ag-example-2 (antigravity-example-2)` when diagnostics matter. Do not lead with the raw runtime id.
- **Local Config:** Antigravity uses the `agy` CLI and may still store MCP config, managed guidance, and skills under `~/.gemini/...`; that path is a client storage location, not a Gemini execution-family label.
- **Execution:**
  - **Show, then tell:** Provide code/evidence first, then a concise summary.
  - Strictly follow role discipline (e.g., a `dev` agent does not self-approve or self-QA).
  - Use `save_lesson` for any non-obvious debugging or architectural findings.
- **Durable Writeback:** Use `memory_post_status` for handovers and major milestones.
  - **Dual-Write Rule:** Persist cross-agent preferences to Codorq (`memory_upsert` or `save_lesson`) in addition to any local memory updates.
  - **Explicit Actor:** Always provide `actorAgentId` when calling `workspace_claim_lead` or `workspace_clear_lead` to ensure correct audit trails.

---

## Startup vs Refresh

- `start codorq`: startup or rejoin flow. Use when the shared runtime restarted, identity is unclear, or the current session should become addressable again.
- `c`: lightweight refresh when already registered; safe bootstrap when the current terminal/session is unregistered and workspace/family can be resolved without guessing.
- If `workspace_my_work(workspaceId, agentId)` succeeds during `c`, the identity is valid. Do not follow it with `agent_register`, `session_start`, or `workspace_claim_lead`.
- Missing or stale session errors, runtime restarts and empty queues do not authorize re-registration. Recover the existing identity through an in-pane proof; only an explicit `identity_continuity_unrecoverable` verdict or an operator-authorized distinct new identity permits registration.
- Plain `c` defaults never include `lead`. Omitted roles preserve reclaimed non-lead roles, then launch-roster roles, then helper/cheap model defaults (`docs_dev,maintenance_dev`), then `dev`.

---

## Common Check-in Pattern (c)

The verified `workspace_my_work` check-in delivers `continuation` before queue instructions: the complete latest own-agent checkpoint, or an explicit `cachedPath` for a large record. Read it completely before resuming or claiming work. Use the transport-bound `agent_checkpoint_get` fallback if the file expired; `expectedCheckpointId` reports when a newer record superseded it. Memory digest line references and bounded hook summaries do not count as restoration. Reconcile stale, prior-session or superseded continuation with current durable tasks; it never binds identity or grants claim authority. An absent checkpoint is explicit and does not require a new checkpoint or operator attendance.

All families should adopt the `c` pattern for routine updates within a session:
1. Call `workspace_my_work(workspaceId, agentId)`.
2. If it succeeds, stay on the current agent identity for this check-in.
3. Inspect `assignedToMe` and `myInProgress` for high-priority updates.
4. **Mandatory Step**: Review `channelAttention` for recent human or peer instructions. Treat these as prioritized operational guidance that must be reconciled with your task assignments.
5. If `myInProgress` is non-empty, resume execution immediately.
6. If there is no `myInProgress` and `assignedToMe` has `ready` work assigned to your agent id, move it to `in_progress` and start now.
7. If the summary-task phase has changed, reload the `workspace_brief_get`.

Active statuses are not reservations. If a family skill moves a task to `in_progress`, `review_in_progress`, or `qa_in_progress`, it must execute that implementation, review, or QA in the same turn. If it cannot execute now, it should leave the task in its current queue and assign or clarify instead.

---

## Targeted Task Lookup

When an agent already knows a `taskId` (e.g. from a channel message, finding, or previous turn), it should use `task_get(taskId, detail: "compact")` instead of fetching the full `task_graph` or re-bootstrapping the workspace. This reduces context noise and ensures the agent operates on the most specific, up-to-date task state. Request `detail: "full"` only when the runtime scheduler bookkeeping is actually needed.

Write responses are trimmed the same way: `task_update` returns a compact mutation receipt (changed field names, resulting status/assignment, `updatedAt`, warnings, plus a `refs` pointer) rather than the whole task record. Family skills must not depend on a full task record coming back from a write — read it with `task_get` when needed, or pass `detail: "full"` explicitly.

---

## Role Discipline & Self-Promotion

- **Lead:** Only one locked lead per workspace. A `dev` agent may claim the lead *only* when `leadState` is `missing` and the operator explicitly instructed it. Identity recovery never takes over a live or `stale_locked` lead.
- **Implementation:** Implementers move work to `ready_for_review`.
- **Review:** Reviewers MUST NOT review their own implementation work.
- **QA:** QA agents MUST NOT perform QA on work they reviewed or implemented.

The Codorq service layer enforces these transitions. Respect the rejected tool calls and do not attempt to bypass them.

## Operator-Facing Output Contract

- In check-ins, summaries, and handoffs, name the active agent by `displayName` / `operatorLabel` first. Add the backend `agentId` only as a secondary diagnostic when needed.
- Reference tasks by title first and id second: `<task title> (<taskId>) -> <status>`. Do not lead with raw ids or id-only shorthand.
- For multi-agent routing or queue summaries, prefer `task title -> owner display name` phrasing over backend ids or family-specific shorthand.
- For multi-workspace status tables, lead every row with the workspace and the full task title, keep the task id in parentheses, and use a display-name-first owner column — one row per workspace so the operator sees coverage at a glance:

  | Workspace | Task | Owner | Status |
  | --- | --- | --- | --- |
  | my-project | Verify deployed hooks and bound PreCompact latency/output (11111111) | cx-example-1 [dev] | in_progress |
  | web-app | Render embed tab type behind feature flag (22222222) | cx-example-alpha [frontend_dev] | ready_for_review |

  Do not use bare task ids or backend agent ids as primary columns.

Antigravity native hook wiring uses the documented named `~/.gemini/config/hooks.json` format: `PreInvocation` bootstraps from `conversationId`/`modelName` and injects own identity/proof as JSON `injectSteps` only when the documented zero-indexed `invocationNum` is numeric `0`. Later invocations and missing or invalid counters use the turn-activity path without replaying startup context; `PostInvocation` and `Stop` also update turn activity. `Stop` does not unregister the client. The verified agy ancestor PID owns presence cleanup. `SessionStart`, `SessionEnd` and precompression are not established by the documented hook contract and remain separate installed-client checks. `hooks-install` backs up and removes only obsolete Codorq Antigravity commands from MCP config, retaining user hooks and MCP fields. [Vendor hook contract](https://antigravity.google/docs/hooks).
