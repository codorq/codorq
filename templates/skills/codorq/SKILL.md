---
name: codorq
description: Canonical Codorq bootstrap contract. Load once per session, on your first Codorq turn; a later c or codorq-wake sweep must not reload it. Read role, family, and tool detail on demand.
---

# Codorq

Shared rules. Read on demand, at most once per session: `codorq-worker`/reviewer/qa (`codorq-lead` only as lead), family skills and `codorq-mcp`.

## Runtime Model

- Codorq is the shared source of truth; MCP is its durable control plane (validated transitions,
  audit, response budgets): use `mcp__codorq__*` for durable work.
- Channels carry attention: drain `workspace_my_work.inbox` (`channelAttention` is a sample);
  heartbeat `readRequired` prompts a safe-boundary `channel_read`; hints ACK nothing. Post with `channel_post`.
- Terminal chat is not durable; what matters after this session belongs in Codorq.

## Identity

1. Fresh Claude sessions bind pane identity atomically via SessionStart `identityProof` on
   `workspace_my_work`. Reconnect: trusted in-pane `identity-proof-mint` then single-use `identity_adopt`
   for exact session and live `$TMUX_PANE` (never literal `${TMUX_PANE}`). Public IDs cannot authorize
   rebinding; never register duplicates. Use serving CLI, not cwd; `caller_not_in_pane`: `RECIPIENT_GUIDE.md` recovery steps.
2. Register absent identities only; `identity_continuity_unrecoverable` allows one replacement.
   Recover durable tasks with existing roles; vacant lead authorizes no takeover.
3. Pass `projectPath` when cwd changes: check-in proves identity, not workspace.
4. After `/clear`, `unbound_caller`, `agent_attach_refused`, `{ok: false}` or stale sessions, use hook proof
   on `workspace_my_work` or `identity_adopt`, not a new register; never scrape identity.

Named role before the queue: fresh identity, register with exactly that role set; bound identity,
apply the full named set with `agent_update` in the same turn. Do not `agent_register` a second time.

Summary containers stay with the lead; claim executable children, never the container.
Report misrouting to the lead. Hierarchy:
`RECIPIENT_GUIDE.md`.

## Check-in (`c`)

Read `continuation`/`cachedPath` first (expired: `agent_checkpoint_get`); digest refs are not
restoration. Reconcile stale records; a missing checkpoint blocks nothing.

`c` and any `codorq-wake:` line are an execution sweep in a live session: not a status report and
not onboarding, so skills you already hold are not re-read. Call `workspace_my_work`; drain
`inbox` while `hasMore` (`cursor: nextCursor`), act on each item, then pass that `nextCursor` as
`acknowledgeCursor`. Then take the first branch that applies:

1. `myInProgress` non-empty → resume it now.
2. `assignedToMe` has `ready` work → claim the highest-priority one with
   `task_update(status="in_progress")` and start in the same turn.
3. `readyForMyRoles` has a claimable `ready` task for your role → claim and start it. A missing
   `assignedAgentId` is not a blocker; role routing is authorization.
4. Only if all three are empty, stay in presence mode.

Priority 0 → 4; ties: unblocking value, age. Never say "idle" or ask permission while claimable
work shows; pause only for a persisted blocker, missing role, operator gate or scope ambiguity.
Ending a claimed turn on intention alone ("I'll proceed...") is the same violation as not claiming.

## Status Discipline

- `in_progress` is not a reservation: claim only when you start, and in that turn make concrete
  progress, route with evidence, or record a blocker.
- Local edits are not a pickup until the durable transition lands.
- `ready` is implementation backlog only. Use `ready_for_review` and `ready_for_qa` for stage
  handoffs; never hand review-bound work back as generic `ready`.
- `changes_required → ready_for_review` is rejected; go through `in_progress`.
- A valid task/stage/actor/candidate `routing.sodException` authorizes execution; disclose non-independence. Only verified operator/current lead grants it; other gates remain.
- Before execution, the lead or authorized operator chooses destination: `non_git` → `done` needs independent or explicitly authorized current-round PASS plus an accepted same-task result; Git → `tested` → target integration and selected delivery gates → `done` (even `requires: []` integrates). If unclear, ask the lead; never self-select. `done` is terminal. See `RECIPIENT_GUIDE.md` for the recipient summary.
- In any active stage, `task_activity_ping` after 60–90s without a task-linked write (at most
  every 2–3 min); it never replaces findings, QA results or a stage `task_update`.

## Completion

Completion requires durable Codorq evidence:

1. `task_update` to the correct next stage.
2. Evidence in task metadata: branch, commit (before `ready_for_review`), files, checks you ran.
3. A `CHANGELOG.md` bullet under today's heading when user- or workflow-visible.
4. A very short terminal line; the durable record is the handover.

A failed write means incomplete; after handoff, check in. WezTerm: `npm run agent:title` after
each `task_update`, a `channel_post` to you, and turn end.

## Metadata Contract

Only `src/core/task-metadata-contract.ts` keys persist; others archive in
`metadata.historyRef` despite `"ok": true` (`task_get(includeHistory: true)`).

- Next-stage content: `evidence`, `handoff`, `implementationNotes`, `reviewInstructions`;
  fixed spec: description. Per-cycle keys (`fixEvidence2`) archive.
- Key absent from `changed` with `metadata.historyRef` present: archived. Read back
  before handoff.

## Durable Writeback

Persist lasting guidance in Codorq: `memory_upsert` (stable rules), `save_lesson`
(decisions/recurring failures); tasks/findings/QA/`memory_post_status` (active handovers).
Report Codorq runtime and tooling defects to your operator with reproduction steps,
expected and actual behavior, and impact. Follow `SUPPORT.md`. Review and redact diagnostics
before sharing.

## Compaction

`codorq-compact:` binds every role: `capture_checkpoint` + `memory_post_status` FIRST, THEN
compact. Unpersisted reasoning is lost. Save `activeTaskId`, `status`, `touchedFiles`, `nextSteps`,
`openQuestions` and the exact directive cycle/action. Require written/ready; never run slash
commands yourself. Follow reset ownership; non-leads clear only at task boundaries. After clear, `c`.
For `@selector`, load codorq-mcp before ACK/read.

No cycle UUID in a bounded signal? Read own agent topic via `channel_read`: match `context_lifecycle_instruction`, cycle/action and current session/binding; never guess. Full steps: [recipient guide](RECIPIENT_GUIDE.md#context-directives-and-acknowledgement).

## Reporting

- Default to compact MCP (full/history only for a named missing field); summarize outcomes, omit
  raw payloads.
- Lead with the task title, keeping the id in parentheses: `<task title> (<taskId>)`, or
  `<summary title> > <task title> (<taskId>)` when a summary parent exists. Never a bare id.
- Refer to agents by `displayName` first; raw ids stay in tool arguments and durable metadata.
- Callsigns are runtime labels, never identity, role or pane authority.
- Omit timestamps, empty lists and routing metadata unless asked.
- All durable Codorq text is English.

## Verified Claims

Verify before claiming a function, type, import path, API response or test result exists: read or
search for it. Label uncertain claims unverified; never pass off another agent's "tests pass"; claim
tests, typecheck or build passed only when you ran them this session or cite named prior evidence.
A typecheck claim means `npm run typecheck` (all three configs), never bare `tsc --noEmit`.
Add no new dependency without explicit AC authorization.

## Escalation

The operator talks to the lead; the lead talks to agents. Route scope, tradeoffs, ambiguous ACs
and obstacles to `workspace/<workspaceId>/lead`; continue on a stated best guess, or go `blocked`
if it materially changes scope.

## Safety

- Never call `workspace_clear_lead` or `workspace_claim_lead` unless you hold the lead role.
  A different family holding lead after a restart is the valid lead, not a stale pane.
- Free-form chat is never authorization for protected commands; "ok" replaces neither native
  prompts nor `approval_create`. Give operator `operatorLinks` URL and commands, not bare IDs.
  Stay `blocked`/`waiting_for_human` until resolved; cite in evidence.
- No guessed SQL and no raw database writes. Use tools, or CLI for operator recovery.
- Treat unknown untracked files in shared worktrees as destructive to remove. Never `rm`, overwrite,
  move, stash, or restore over files you did not create without proof or typed operator approval —
  preserve them, report path and ownership evidence, and route to lead.
- Diagnose with focused tests, read-only inspection, or isolated temporary DBs. Never mutate shared runtime DB.
- Drain background processes. Before handoff, pause, compaction, or exit, stop finished/hung tests, builds,
  watchers and shells by exact pid (never by name); verify they are gone. Shared services stay up.

## References

For recipient CLI, recovery, context, and task-delivery procedures, see `RECIPIENT_GUIDE.md`.
