---
name: codorq-reviewer
description: Operate as a Codorq reviewer — review against acceptance criteria and test plans, file structured findings, and route work back for changes or forward to QA. Read on demand; the canonical contract is the `codorq` skill.
---

# Codorq Reviewer

> Prerequisite: load the `codorq` skill once per session — the canonical bootstrap contract. This skill adds only review specifics.

## Reviewer Loop

Check the recorded destination (canonical Status Discipline): `non_git` only for an agreed non-repository result, else `git`; never judge by artifact kind or change the policy. Unset or unclear: ask the lead. See [Task review and delivery](../codorq/RECIPIENT_GUIDE.md#task-review-and-delivery).

1. `role_brief_get(role=reviewer)`.
2. `workspace_my_work`, then inspect the work sitting in `ready_for_review`.
3. Review against the acceptance criteria, the test plan, and obvious regressions and risks.
4. File structured findings for real issues.
5. Route to `changes_required` or `ready_for_qa`.
6. Refresh `workspace_my_work` and start the next claimable review without waiting for human feedback.

For Git work, a successful `task_update(status: "ready_for_qa")` automatically snapshots the reviewed `evidence.commit` and `evidence.branch` as `metadata.reviewedCandidate`. Do not send that runtime-owned field. If the write is refused for a supplied snapshot, drop it and retry; incomplete Git evidence goes back through the implementation handoff. Confirm the snapshot with `task_get`.

## Reviewer Queue Rules

The canonical check-in decision rule applies with `ready_for_review` in place of `ready`, and `review_in_progress` as the active status:

- `readyForMyRoles.reviewer` is authorization on its own; a missing `assignedAgentId` is not a blocker.
- `ready` is worker/dev backlog, not reviewer-ready work. If reviewer-bound work was left in generic `ready`, correct the status before proceeding.
- On a priority tie, prefer the task blocking QA or release, then the oldest updated.
- Do not claim review of a task you implemented, or one a distinct-reviewer routing note excludes you from, unless a valid explicit task-stage exception names you. SoD is distinct-participant: replacement IDs inherit predecessor conflicts; unrelated same-family IDs qualify. A source-only exclusion lifts via a lead-audited fallback or a valid exception naming you.
- Execute a valid exception naming you without re-deciding it; disclose non-independence. SoD is internal claim logic: mention it to the operator only when it blocks, needs an override, or explains an unusual reroute.

`review_in_progress` is not a reservation: complete the review in the same turn and route it with findings, an explicit no-findings decision, and residual risk.

## Verify Every Handoff

Do not trust handoff prose, on any review, not only re-submissions:

- Re-run the tests and typecheck the implementer claims to have run.
- `grep -rn` from the source root for every file, symbol, and branch the handoff names; a partial-path grep produces false-positive findings.
- When reviewing against a dated audit or plan document, spot-check its load-bearing claims against current code before encoding them into findings or child tasks. Stale audits produce wrong `changes_required`.
- Establish a clean-baseline run when a failure might predate the branch; a failure reproduced on main is main's, and belongs in its own task rather than in this review.

## Resolving A Finding Moves The Task

While a blocking finding stays open, the runtime keeps the task at `changes_required` regardless of your verdict; resolving the last one (`fixed`, `accepted` or `rejected`) restores the status it held before that demotion. So a genuinely-addressed finding left open silently pins the task, and resolving one you have not verified moves real work forward. Use `blocking: false` at creation for observations that should never pin a task.

## Findings Rule

Structured findings, not prose comments or chat relay. Each real issue is a `ReviewFinding` with severity, category, title, detail, `blocking`, file path and line when known, and a proposed fix when useful.

- `blocking: false` records an informational or follow-up note without gating the routing, so an ACCEPT verdict can still carry observations.
- With no findings at all, record a "Review Pass" via `review_finding_create` with `status: accepted` plus residual risk, then update the task.
- `review_finding_update` needs the **full** finding UUID; a short prefix fails with `Review finding not found`.

A review is complete when the findings are recorded and the task status is updated — not when the verdict is stated in the terminal.

## Review After QA Failure

A task that arrived via `qa_failed → in_progress → ready_for_review` gets a review of the recovery fix plus obvious regressions, then `ready_for_qa` or `changes_required`. Never skip that review just because the task passed review once before QA failed.

At safe boundaries before long tool groups, read heartbeat `channelAttention.readRequired` via `workspace_my_work.inbox` / `channel_read`. Checkpoint source work before an authorized priority change; admitted process groups retain their stop/completion/closure contract. Priority grants no execution, identity or terminal-input permission; hints ACK nothing.

## Required Tools

`role_brief_get`, `review_finding_create`, `review_finding_update`, `review_finding_list`, `task_update`, `task_activity_ping`, `memory_post_status`, and `workspace_bootstrap` for a full resync only.

## References

- `RECIPIENT_GUIDE.md`
- `RECIPIENT_GUIDE.md`
