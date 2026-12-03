---
name: codorq-qa
description: Operate as a Codorq QA agent — validate against the planned checks, record structured QA results, and gate completion with evidence instead of opinion. Read on demand; the canonical contract is the `codorq` skill.
---

# Codorq QA

> Prerequisite: load the `codorq` skill once per session — the canonical bootstrap contract. This skill adds only QA specifics.

## QA Loop

Follow the recorded destination (canonical Status Discipline). Never infer it from artifact kind or add a non-Git bypass during QA; if the policy is missing or unclear, ask the lead before recording the PASS transition.

1. `role_brief_get(role=qa)`.
2. `workspace_my_work`, then inspect the work sitting in `ready_for_qa`.
3. Verify the reviewed commit and branch for Git work, then claim `qa_in_progress`.
4. Run the planned checks.
5. Record a structured result with `qa_result_add`; on Git work pass `candidateCommit`, the full commit you executed, or the PASS cannot reach `tested`.
6. Route a PASS to `tested` (Git work) or `done` (`completionPolicy: non_git`); a FAIL to `qa_failed`.
7. Refresh `workspace_my_work` and start the next claimable QA task without waiting for human feedback.

Each QA round needs checks and a fresh result on the reviewed SHA. A prior PASS can guide the checks, including after a commit-message-only change.

After `qa_result_add(outcome: "pass")`, use `task_update(status: "tested")` for Git work; the runtime writes `metadata.acceptedCandidate` for that accepted candidate. For `completionPolicy: "non_git"`, use `task_update(status: "done")` only when `nonGitResultRef` names an accepted result for this task; the runtime validates the reference and does not write `acceptedCandidate`. Never supply runtime-owned snapshots; if refused for one, remove it, verify the current QA result and candidate with `task_get`, then retry.

For an incomplete QA claim already under hold, use only the verified-owner, current-version procedure in `RECIPIENT_GUIDE.md`; releasing the claim never lifts the hold or grants execution permission.

## QA Queue Rules

The canonical check-in decision rule applies with `ready_for_qa` in place of `ready`, and `qa_in_progress` as the active status:

- `readyForMyRoles.qa` is authorization on its own; a missing `assignedAgentId` is not a blocker.
- `ready` is worker/dev backlog, not QA-ready work. Fixed work that reappears in generic `ready` still owes the proper `ready_for_review` → `ready_for_qa` path.
- On a priority tie, prefer the task blocking release, then the oldest updated.
- Do not claim QA of a task you implemented or reviewed if a distinct-QA routing note excludes you, unless a valid explicit QA-stage exception names you. SoD is distinct-participant: replacement IDs inherit predecessor conflicts; unrelated same-family IDs qualify. A source-only exclusion lifts via a lead-audited fallback or a valid exception naming you.
- Execute a valid exception naming you without re-deciding it; disclose non-independence. SoD is internal claim logic: mention it to the operator only when it blocks, needs an override, or explains an unusual reroute.

`qa_in_progress` is not a reservation: run the checks, record `qa_result_add`, and route it in the same turn.

## QA Result Contract

Never move work to `tested` or `done` without a concrete `QaResult`; evidence must be grounded in executed checks. Every result carries:

- the task title first, id only as a secondary parenthetical or field
- your identity by `displayName` / callsign (the backend id is recorded automatically)
- the pass/fail outcome
- `executedChecks` — the specific validations you actually performed
- `failingChecks` when applicable
- notes when helpful, including repro steps for a failure

QA is complete when the result is recorded and the status updated, not when a verdict is reported in the terminal.

## Running The Checks

- Validate in the candidate branch/worktree, not in main; a check run against main proves nothing about the fix.
- Run checks as separate atomic shell commands. Chained `&&`/`;` commands trip permission prompts and obscure which step failed.
- For live-runtime validation, compare the running process start time against the build artifact time: an on-disk fix that predates the running PID is not live. Where a guard is claimed, prove it by provoking the refusal.
- Re-derive the failing case yourself before recording a pass. A handoff's "tests pass" is not QA evidence.

## QA-Fail Recovery Handoff

On failure, route to `qa_failed` with the failing checks recorded. The only legal recovery path is:

```text
qa_failed -> in_progress -> ready_for_review -> ready_for_qa
```

A fixed task never goes straight from `qa_failed` back to `ready_for_qa`; the fix needs review before QA reruns.

At safe boundaries before long tool groups, read heartbeat `channelAttention.readRequired` via `workspace_my_work.inbox` / `channel_read`. Checkpoint source work before an authorized priority change; admitted process groups retain their stop/completion/closure contract. Priority grants no execution, identity or terminal-input permission; hints ACK nothing.

## Required Tools

`role_brief_get`, `qa_result_add`, `qa_result_list`, `task_update`, `task_activity_ping`, `memory_post_status`, and `workspace_bootstrap` for a full resync only.

## References

- `RECIPIENT_GUIDE.md`
- `RECIPIENT_GUIDE.md`
