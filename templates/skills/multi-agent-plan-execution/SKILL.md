---
name: multi-agent-plan-execution
description: Coordinate one lead and multiple Codorq participants for structured execution, review, QA, and final synthesis using durable workspace and task state. Use for parallel implementation, PR review, and cross-repo delivery where channel traffic alone is not enough.
---

# Multi-Agent Plan Execution

Use this skill when a shared outcome needs explicit leadership, task routing, review findings, QA evidence, and durable completion criteria.

## Core Rule

Treat Codorq as the source of truth.
Do not rely on transient chat or channel traffic as the only execution record.

## Operator-Facing Naming

In every operator-facing line produced by lead, developer, reviewer, or QA agents — routing notes, fleet dispatches, handovers, review/QA summaries, restart announcements — name agents by `displayName` / `operatorLabel` / callsign first (e.g. `cl-example-gamma`, `cx-example-alpha`, `ag-example-beta`). Append the raw backend agent id in parentheses only when the message is a routing/session diagnostic where the id actually helps. Backend ids still go into MCP call arguments, `actorAgentId`, `assignedAgentId`, durable task metadata, and tool parameters. See `docs/agents/AGENT_GUIDELINES.md` § Operator-Facing Naming.

When speaking directly to the operator, lead every task reference with a short title and keep the Codorq task id in parentheses. Do not use bare UUIDs, short ids, or external ticket keys as the primary task reference in human-facing routing or status text.

## Recommended Role Split

- Lead
- Developer
- Reviewer
- QA
- Human operator when needed

## Lead Protocol

Keep summary containers in the lead coordination lane. Assign executable child tasks to
participants, including a scoped synthesis child when consolidation itself is work. Create
children with `metadata.parentTaskId` and `metadata.summaryTaskId` in the initial call; do not
start a separate summary workflow on an ordinary leaf. Follow the hierarchy and recovery rules
in `RECIPIENT_GUIDE.md`.

1. Load workspace context with `workspace_my_work` or `workspace_brief_get`. Do not use full `workspace_bootstrap` for routine checks.
2. Confirm lead ownership.
3. Break the goal into small verifiable tasks.
4. Define `requiredRoles`, acceptance criteria, and test plan.
5. Release only executable tasks to `ready`.
6. Track findings, QA failures, and blockers.
7. Publish the final synthesis and completion signal.

## Developer Protocol

Every plan names the final destination before execution. `non_git` is for agreed local/non-repository results (including local code); independent current-round QA PASS plus an accepted same-task result closes at `done`. `git` is for repository-bound work; QA ends at `tested` until lead integration and selected gates pass. Local-only Git integration may omit push/CI/deploy/package receipts but still verifies the target branch. Decide by destination, not artifact kind; see [Task review and delivery](../codorq/RECIPIENT_GUIDE.md#task-review-and-delivery).

1. Take only tasks that are truly ready.
2. Set work to `in_progress` when starting.
3. Implement and run the promised checks.
4. Move finished work to `ready_for_review`.
5. Publish durable handover status when useful.

## Reviewer Protocol

1. Review against the task contract.
2. Write structured review findings.
3. Route work to `changes_required` or `ready_for_qa`.
4. Explicitly state residual risk when there are no findings.

## QA Protocol

1. Run the planned checks.
2. Record a structured QA result.
3. Route a failed result to `qa_failed`. A passing Git task moves to `tested`; only an explicitly
   `non_git` task with an accepted same-task result moves directly to `done`.
4. The lead owns Git integration and final `done` closure; QA must not close Git work directly.

## Recommended Tool Set

- `workspace_bootstrap`
- `task_create`
- `task_update`
- `task_dep_add`
- `task_graph`
- `review_finding_create`
- `review_finding_update`
- `review_finding_list`
- `qa_result_add`
- `qa_result_list`
- `memory_post_status`
- `memory_flush`

## When To Use This Skill

Use it for:
- multi-agent PR reviews
- lead-driven implementation plans
- cross-repo delivery scopes
- investigation plus synthesis workflows
- any execution where the result must survive session boundaries

## References

Read these before using the skill for a serious delivery workflow:
- `RECIPIENT_GUIDE.md`
