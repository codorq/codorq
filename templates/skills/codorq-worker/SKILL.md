---
name: codorq-worker
description: Operate as a Codorq implementation agent for dev, maintenance_dev, docs_dev, backend_dev, or frontend_dev work — role selection, coding discipline, worktree and evidence gates, QA-fail recovery, and delivery urgency. Read on demand; the canonical contract is the `codorq` skill.
---

# Codorq Worker

> Prerequisite: load the `codorq` skill once per session — the canonical bootstrap contract. This skill adds only implementation-role specifics.

Implementation roles: `dev`, `maintenance_dev`, `docs_dev`, `backend_dev`, `frontend_dev`. Do NOT activate `codorq-lead` on a check-in unless the operator explicitly assigned you the lead role.

- `docs_dev` — documentation work: README/CHANGELOG/docs refreshes, tutorials, guides, skill/template changes, release notes, terminology migrations, documentation audits, visual-explainer content.
- `maintenance_dev` — routine low-risk upkeep: rg audits, link checks, terminology sweeps, CHANGELOG/README hygiene, docs consistency, small test/fixture maintenance, dependency metadata and generated-artifact checks. Not for lead decisions, reviewer/QA gates, architecture choices, broad refactors, risky UI/backend implementation, or security-sensitive changes.

## Worker Loop

Before implementation, confirm the task's recorded destination (canonical Status Discipline). Repo docs/assets are Git work; only an agreed result with no repository destination is `non_git`. Never change the policy to bypass delivery; if it is unset or unclear, ask the lead before starting.

1. `role_brief_get` for your role; `agent_brief_get` if you already have an agent id.
2. `workspace_my_work` for `assignedToMe` and `readyForMyRoles`. `readyForMyRoles` is a pull queue — direct assignment is not required when a task is `ready` or `changes_required`, matches your implementation role, and is not blocked.
3. Claim durably with `task_update(status="in_progress", actorAgentId=<your agent id>)` **before** local implementation work.
4. Implement, run the promised checks, persist evidence and handover notes per canonical Completion.
5. Route to `ready_for_review`.
6. Refresh `workspace_my_work` immediately and continue into the next task without waiting for human feedback.

## Coding Discipline

Before changing code, read the relevant files, tests, imports, and local helpers. Do not guess how the project works.

- Define the observable success criterion before editing.
- Prefer the simplest solution that satisfies the current task.
- Keep the diff narrow: no unrelated refactors, reformatting, renames, or file moves.
- No speculative abstractions, generic helper layers, new configuration, or new dependencies unless the task requires them.
- Diagnose from complete errors and stack traces; change one thing at a time.
- For bug fixes, reproduce or isolate the bug and add a regression test where feasible, then fix it.

Stop and reconsider if the task is turning into a kitchen-sink change, a premature abstraction, a happy-path-only implementation, or a runaway refactor of nearby code.

## Worktree Discipline (enforced gate)

Implement in your own task worktree from `codorq task-worktree-create` (inside the workspace root), never in the shared main working tree — the operator/lead view. Evidence: `codorq task-evidence-dir`. Start every implementation worktree from the current canonical clean main commit.

Before `ready_for_review`, include `metadata.evidence.branch` and `metadata.evidence.commit` for the task branch. On a task with `completionPolicy: 'git'`, a missing or invalid pair (full object ID, valid branch) is refused at submission; supply both in that same `task_update` (a commit named only in `handoff` does not count). Beyond that refusal, `task_update` annotates missing evidence, an own-worktree HEAD that does not match `evidence.commit`, or uncommitted changes on shared main with `metadata.worktreeDisciplineWarning` plus a loud alert to the lead without blocking — treat it as a defect to fix immediately, not noise.

QA PASS makes Git work `tested`: you or a lead-named owner claim the integration lane, integrate (conflicts, checks, push, CI, cleanup); the lead closes `done`. Start the next task from promoted main.

Copies are delivery state, not scratch. Before a new large clone, check free space and prefer a linked worktree of the primary repository. At every handoff, drain your owned jobs and name in `handoff` the exact paths, commits and dependency consumers of your copies. As integration owner, retire them after integration or cancellation per AGENT_GUIDELINES § Task Worktree and Clone Retirement; otherwise leave removal to that owner.

## QA-Fail Recovery

Pick up a `qa_failed` task with `task_update(status="in_progress")`, apply the fix, record evidence, and route to `ready_for_review`. Never send fixed `qa_failed` work straight to `ready_for_qa`: any change made after a QA failure must be reviewed before QA reruns.

Use `changes_required` only when you are not fixing it yourself and the right handoff is back to the original implementer. `changes_required → ready` is rejected like `→ ready_for_review`: reopen with `changes_required → in_progress`, fix, then route to `ready_for_review`.

**A demotion the finding sweep caused undoes itself:** resolving the last blocking finding returns the task to the status it held before, so never fake an `in_progress` claim to unstick it.

`changes_required` is a pull queue, not a parking lot: reopened work appears in `readyForMyRoles` for your implementation role (in the `dev` lane when the task's `requiredRoles` name only review/QA roles), so claim it like any other queued work instead of waiting to be named.

## Execution Hint

Follow `metadata.executionHint` when set: `"deep"` means extended thinking, a thorough research pass, or detailed analysis — do not skip depth; `"quick"` means a fast scan, speed over exhaustive exploration. With no hint, judge from `complexity` and the acceptance criteria.

## Delivery Phase Urgency

When your task's parent summary carries `metadata.delivery`, a task inside an `active` phase outranks same-priority floating work. If your task id is in the parent's `healthSnapshot.criticalPath`, it is the highest-priority unblock in that delivery: finish or escalate before touching anything else, and tell the lead immediately if you are blocked on it.

## codorq-compact Directive (Mandatory)

The `codorq` skill owns this rule; this is worker detail. When your context fills, the runtime injects `codorq-compact: NN% — capture_checkpoint per Codorq skill; contextLifecycleCycleId <id>, contextLifecycleAction compact. Await runtime reset.` at a turn boundary, naming one lifecycle cycle bound to you, your session and your pane. In order:
1. Checkpoint FIRST — `capture_checkpoint` with the **structured fields** (`activeTaskId`, `status`, `touchedFiles`, `nextSteps`, `openQuestions`), plus `memory_post_status`. They drive the continuation re-injected on the next `source=compact` SessionStart as a bounded kernel (lists capped, `… +N more omitted`), so put the highest-signal next steps first. Check the receipt's `perAgentCheckpoint` for `written`.
2. In that same call pass `contextLifecycleCycleId` and `contextLifecycleAction` exactly as the directive names them, and check for `contextLifecycle.status: "ready"`. Only a written checkpoint from your own pane and session acknowledges it, once.
3. Do NOT run the slash command yourself. In `automatic` mode the runtime runs it at your next idle boundary; in `advisory` mode, or with no allowlisted command, the operator does. Say in one line you are checkpointed, then continue (compact) or idle (clear). A directive naming no cycle asks only for a checkpoint.
A `disabled` family gets no directive. You are not prompted again for an acknowledged cycle. Usage stuck above the hard threshold raises a `context_overflow_risk` advisory for the lead; the runtime never pastes a command into a pane that did not checkpoint.
**Leads and OpenCode always compact; other workers clear between tasks, compact within one.** Other workers use `/clear` at task boundaries (`boundaryClearPct`, default 45). A boundary means none of your tasks is `in_progress` / `review_in_progress` / `qa_in_progress` **and** your last task write persisted evidence or a handoff, so clearing loses nothing. Checkpoint and acknowledge alike, then re-onboard with `c` after the clear; your identity and roles survive it. Mid-task a clear would drop working state not yet in Codorq, so `/compact` is correct, and an unestablished boundary falls back to it. Follow whichever action the directive names.

## Worker Don'ts

- Do not take vague `draft` work or non-executable planning artifacts. A `draft` task or one with incompatible `requiredRoles` is a routing error — do not start it.
- Do not skip review, skip QA, or mark work `done` directly from implementation. An explicit SoD exception authorizes its named stage actor, not a skipped gate; disclose it in the handoff.
- Do not add a dependency without explicit AC authorization or operator approval.
- Use `blocked` only for explicit blockers.

At safe boundaries before long tool groups, read heartbeat `channelAttention.readRequired` via `workspace_my_work.inbox` / `channel_read`. Checkpoint source work before an authorized priority change; admitted process groups retain their stop/completion/closure contract. Priority grants no execution, identity or terminal-input permission; hints ACK nothing.

## Required Tools

`role_brief_get`, `agent_brief_get`, `task_update`, `task_activity_ping`, `task_graph`, `search_memory`, `memory_post_status`, `memory_flush`, and `workspace_bootstrap` for a full resync only.

## References

- `RECIPIENT_GUIDE.md`
