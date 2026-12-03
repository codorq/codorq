---
name: codorq-mcp
description: Codorq MCP contracts for startup, identity, tasks, delivery and memory. Read on demand after codorq.
---

# Codorq MCP

> Load `codorq` once per session: canonical bootstrap contract.

## Transport Boundaries

MCP is the durable control plane; channels are transport. Consequences:

- CLI fallback is for MCP tool unavailability after supported hydration/retry, or operator/admin recovery. It must stay a thin wrapper over the same backend — never a raw DB or socket-only bypass.
- Never open raw sockets. On heartbeat `channelAttention.readRequired`, read at safe boundaries via `channel_read` / `workspace_my_work.inbox` (drain `hasMore`, then explicit `acknowledgeCursor`; attention is a sample). Hints ACK nothing; post via `channel_post`.
- Never substitute `npm run dev -- c`, direct HTTP MCP, raw SQL or socket calls for a normal `c`; tools still missing after hydration → report the gap and wait.

## Startup Protocol

1. Identity first: fresh Claude passes SessionStart `identityProof` to its first `workspace_my_work`, binding pane identity atomically. Other reconnects use `identity_adopt`. Call `agent_register` only for a verified fresh session (no live pane-bound identity, or a genuinely fresh non-terminal MCP-only launch) or an explicit `identity_continuity_unrecoverable` outcome (never an unbound reconnect or missing pane hint) — **never** in an occupied pane for a different workspace.
2. `workspace_brief_get` (compact workspace view), `role_brief_get`, `agent_brief_get`, `workspace_my_work` (assigned work, QA, findings, attention). Skip `workspace_bootstrap` on routine onboarding/check-in.
3. Check the active summary task phase (planning, review, analysis, or released execution) before starting; implementation requires released execution.

Plain `c` is also the onboarding entry after `/clear` or stale/missing-session errors: follow the documented family procedure to establish process ownership and recorded continuity first (`identity-proof-mint` → `identity_adopt` or `identityProof` on `workspace_my_work`); only use `agent_register` for a verified fresh session or explicit `identity_continuity_unrecoverable`. Omitted roles: reclaimed non-lead → launch roster → helper/cheap `docs_dev,maintenance_dev` → `dev`.

A different workspace never permits dropping `primaryPaneId`, duplicate registration, foreign adoption, or wrong-scope role edits. `identityProof`/`identity_adopt` (or non-terminal `needs_rebind`) authenticates MCP; wake requires verified pane ownership (`workspace_scope_mismatch` stops to reconcile). Dead-incumbent takeover ([AGENT_GUIDELINES](../../../docs/agents/AGENT_GUIDELINES.md#one-live-session-per-agent-id) in repo, or `docs/agents/AGENT_GUIDELINES.md#one-live-session-per-agent-id` when installed) requires proven exit, never live migration or unregister loops.

## Terminal Pane Binding (required for wake injection)

Wake (`workspace_agent_prompt`) requires a live pane binding, created from the tmux pane id by Claude SessionStart or initial Codex/Antigravity registration and retained across check-ins. Presence/heartbeat alone cannot bind: wake refuses `missing_binding_no_candidate_panes`.

Do not re-register on `c` to refresh it. Use serving CLI, not cwd. On `caller_not_in_pane` with denied inspection, seek scoped own-pane approval; never bypass guards (see `RECIPIENT_GUIDE.md`). Reconnects leave the transport unbound: Claude passes a fresh hook `identityProof` on `workspace_my_work`; when transport A reconnects as B without that proof, use trusted in-pane `identity-proof-mint` then single-use `identity_adopt` (verifying exact session and live `$TMUX_PANE`, never literal `${TMUX_PANE}`). Public IDs alone cannot authorize `session_start` rebinding. Authenticated adoption revokes A. Same-session moves need proven old-pane absence and an unoccupied destination.

`agent_register` is not idempotent and is for genuinely fresh sessions or explicit `identity_continuity_unrecoverable` recovery (where `priorAgentId` + `sessionId` disambiguate — **compare the returned `agentId`** with expected and report both on `workspace/<workspaceId>/lead` on mismatch without re-registering), never routine check-ins or duplicates. Env hints (`CODORQ_SESSION_ID`) or IDs never prove ownership or auto-reclaim sessions.

First registration only (no pane-bound identity; follow `RECIPIENT_GUIDE.md` and your family skill). Use the family procedure below to verify the **process pane id** from native process ancestry. Treat inherited `$TMUX_PANE` only as a hint. Never use bare `tmux display-message -p '#{pane_id}'`, which returns the **currently focused pane** in a shared client. If the family procedure cannot establish pane ownership, report the gap.

1. Claude: pass SessionStart `Identity Proof:` as `identityProof` on first `workspace_my_work`.
2. Codex: run `node <serving-runtime-root>/dist/index.js codex-bootstrap [--workspace <id>] [--roles <roles>]` in your pane and follow `nextCall` on the original transport.
3. Antigravity: `agent_register` on original transport → `node <serving-runtime-root>/dist/index.js terminal-evidence` in own client shell → `session_start` on that transport with **returned registration `sessionId`** + `primaryPaneId` → `workspace_my_work`.

Genuinely non-terminal MCP-only (`metadata.nonTerminal: true` / `terminalMode: "none"`): `agent_register` on original connection is MCP-only (no pane binding or wakes), and an existing non-terminal ID has no proof-based reconnect recovery (no duplicate register or reclamation promise). Missing `$TMUX`/pane hints in a terminal client require family ancestry discovery or reporting the gap, not non-terminal mode.

Codex `unbound_caller`: use `codorq-codex` own-pane proof recovery.

## Check-in Mechanics

Restore continuation per `codorq`.

The decision rule is canonical; specific here:

- A successful `workspace_my_work` for your current `agentId` means you do not also need `agent_register`, `session_start` or `workspace_claim_lead` in that check-in.
- Known `taskId` → `task_get(taskId, detail: "compact")`; `detail: "full"` only for dispatch/routing bookkeeping.
- An empty queue means presence mode, not missing identity; identity errors follow canonical Identity.

Runtime-originated `codorq-wake:` lines (and legacy `wake:auto`) follow the canonical `c` sweep.

## MCP Session Recovery

After a restart, network blip or upgrade the transport can go stale; the server returns a `data.recovery` hint with:

- `-32001 Unknown MCP session ID` (`unknown_session_id`)
- `-32000 Bad Request: initialize request required …` (`initialize_required`)
- `-32000 Bad Request: Missing MCP session ID` (`missing_session_id`)

On any of these, recover through MCP: re-initialize the transport (the client SDK does this on reconnect), run `identity-proof-mint` from the current pane, adopt when it issues a proof, correct a wrong recorded model with `agent_update`, run `workspace_my_work`, then post a breadcrumb on `workspace/<workspaceId>/lead` and resume. Register (with `metadata.model` so the capability tier resolves) only when proof minting explicitly returns `identity_continuity_unrecoverable`, and exactly once. Do not fall back to direct SQLite/Postgres, CLI commands that bypass MCP write paths, or terminal narration in place of the durable write you just lost.

## Task Field Contracts

Dispatch executable children, never summary containers. Hierarchy:
`RECIPIENT_GUIDE.md`.

Statuses: `draft`, `ready`, `in_progress`, `blocked`, `ready_for_review`, `review_in_progress`, `changes_required`, `ready_for_qa`, `qa_in_progress`, `qa_failed`, `tested`, `done`, `cancelled`.

Before `draft -> ready`, persist nonempty `metadata.acceptanceCriteria` and `metadata.testPlan` arrays plus either `requiredRoles` or `assignedAgentId`. In MCP `task_create` and `task_update`, each top-level checklist accepts a string or string array. MCP normalizes these inputs into metadata arrays before validation.

- `priority` is 0..4 where 0 renders as P0 and is highest. Not a 0..100 scale.
- `complexity` is 1..5 (1 trivial, 3 standard, 5 frontier); `complexity > capabilityTier` raises `task_capability_mismatch`.
- `metadata.executionHint`: `"deep"` for extended thinking or a deep research pass, `"quick"` when speed wins.
- Pass full UUIDs to `task_update` and `review_finding_update`; a short prefix fails with a confusing not-found or FK error.

## Workflow Gate

Summary tasks are gated: `Start Planning` for delivery work, `Start Review` for PR/doc review, `Start Analysis` for research/spec work. Delivery is planning (with review/QA strategy input) → approval → released execution; a summary task's existence is not permission to implement.

## Delivery Metadata

Completion destination and `deliveryPolicy` are canonical (Status Discipline). Top-level delivery summaries carry `metadata.delivery`: `strategicContext`, `phases[]` (`pending | active | released | done`), `operatorNotes[]`, and read-only `healthSnapshot`. `task_update` merges `phases[]` by `id` and appends `operatorNotes[]`. `summary_task_brief_get` returns it with the living brief. `workspace_my_work` `leadView.activeDeliveries[]` (priority-sorted, active-phase first, stalled flagged) is the primary orchestration signal.

## Memory Tools

- `memory_upsert` (durable rules/preferences), `capture_checkpoint` (session ends/compaction), `memory_flush` (milestones/promotion), `save_lesson` (reusable lessons only), `search_memory` (before asking the human).
- Never `save_lesson` transient routing, callsign, pane, or batch status (use `memory_post_status`, `channel_post`, `capture_checkpoint`, or task metadata). Prefer `memoryType`, `topic`, `sourceRef`, `confidence`.

## Size Safety

HEAVY tools default to summaries (`workspace_my_work`/`task_ready` routinely; `task_graph` for planning; compact `task_get` for single tasks; `task_update` returns a receipt — act on `actionRequired`). Oversized responses return a `file-ref` envelope.

- `jira_in_progress_sync`: update Jira with your Jira tool (Codorq never calls Jira), then set `task_update` `metadata.jiraSync.outcome.status` = `success | already_active | unavailable | failed`. A Jira sync failure never blocks or reverts the Codorq transition (see `RECIPIENT_GUIDE.md`).

## End-of-Session Protocol

Before exit or aggressive compaction: (1) `capture_checkpoint`, (2) `memory_post_status` for handovers, (3) update open tasks, (4) unregister (`channel-unregister`, `agent-unregister`) **only on real exit** (leaving, rotating, offline/quota-disabled, paused/removed) — never after routine `c`, empty queue, or presence-mode standby.

## Review And QA Flow

Implementation → `ready_for_review` → findings → `changes_required` or `ready_for_qa` → QA result → `tested` (Git) / `done` (accepted `non_git`) or `qa_failed`; the lead closes tested Git work after integration and the selected delivery gates. Findings and QA results are the artifacts — prose-only commentary substitutes for neither.

A valid Git review transition writes `metadata.reviewedCandidate`; after an independent current-round PASS, Git work moves to `tested` and the runtime writes `metadata.acceptedCandidate`. `non_git` QA moves to `done` with an accepted same-task `nonGitResultRef`; the runtime validates that reference and does not create `acceptedCandidate`. Never include either snapshot in `task_update` metadata. If refused for a caller-written snapshot, remove that key and retry the valid stage transition; a missing Git snapshot returns through implementation and independent review, never a backfill.

## References

- `RECIPIENT_GUIDE.md`

## Operator holds

Respect runtime/group/workspace holds (`draining`: no new claims/wakes, owned work finishes handoff; `paused`: stops continuation). Family selection narrows a hold. Holds compose: ending one never clears another hold, workspace status, family policy, agent pause, release hold or restart drain. Read durable hold state with `operator_hold_list`; only an authorized operator or permitted lead may set/end holds. Never change identity or self-dispatch to bypass a hold.

## Context Directive Protocol

`context_directive_protocol`: offer, read ENTIRE contract, then ACK exact challenge/digest.
For `@selector`, read exact selector/action; checkpoint with returned FULL UUID/action.
Stale/missing: refuse. No latest guess or self-reset. Lookup is not ACK.
