---
name: codorq-pr-review
description: Run a Codorq-backed pull request review with one lead and one or more reviewer agents. Use when the user asks for a PR review, pull request review, merge request review, or multi-agent code review that should produce durable findings and a consolidated verdict.
---

# Codorq PR Review

> Prerequisite: the `codorq` skill carries the canonical bootstrap contract — runtime model, identity, check-in, status, completion, writeback, reporting, escalation, and safety. Load it once per session. Read `codorq-reviewer` for the review loop and findings contract. This skill adds only what is specific to pull request review and does not restate those rules.

## Never Auto-Publish

No comment, review, approval, or status change is ever posted to GitHub, GitLab, Bitbucket, or any external system without explicit human confirmation. Findings live in Codorq until the operator reviews and approves the consolidated output. The operator is always the final publisher.

Before any of: posting a PR comment or review; approving or requesting changes via `gh`, `glab`, or Bitbucket MCP; changing PR status, labels, or assignees — you MUST

1. present the operator briefing, the consolidated findings, and the proposed PR comment text as one review-ready package,
2. wait for the operator's explicit approval and any edits, and
3. treat silence or ambiguity as "do not publish".

On approval, publish exactly the approved content — no additions, no rewording. On a change request, iterate locally on the draft only.

## Operator Briefing

Always brief the operator, once when the PR is fetched (before child tasks are dispatched) and again at synthesis. Keep it terse — 6–12 lines:

- **Title and link.** PR title + URL.
- **Purpose.** One or two sentences on what the PR is trying to achieve and why, from the description, linked tickets, and commit messages.
- **Implementation summary.** What was actually done, in plain language — files touched, behavior added/changed/removed, migrations, config changes, new dependencies.
- **Surface area.** Lines changed, files changed, modules touched.
- **Risk hotspots.** Schema migrations, auth/security, concurrency, public API, data backfill, removed code.
- **Open questions.** Only if the operator should clarify something with the author first.

Attach it to the summary task description or as a structured `memory_post_status` entry. The operator should be able to skim the brief and form their own opinion before reading findings.

## Lead Protocol

1. Resolve or create the workspace for the repository under review.
2. Call `pr_review_start` with the PR URL and your agent id — it creates the summary task and scoped reviewer child tasks with the right metadata. Attach extra metadata with `task_update` on the generated summary task.
3. Split the review into small, non-overlapping child tasks, each with clear scope, acceptance criteria, test plan, priority, complexity, and expected output format.
4. Release child tasks by role with `requiredRoles: ["reviewer"]`; use a direct `assignedAgentId` only when a specific reviewer is needed.
5. Route completed review tasks to synthesis only after structured findings or explicit pass findings are recorded.

### Recommended Two-Reviewer Split

Use this default unless the PR suggests a better boundary.

- **Reviewer A — correctness and runtime behavior:** business logic, backend/runtime behavior, data model and migration risk, concurrency and lifecycle, security-sensitive behavior, tests that prove correctness.
- **Reviewer B — integration and maintainability:** API contracts, frontend/operator UI behavior, documentation and configuration, regression risk, readability, missing edge-case coverage.

## Reviewer Protocol

Follow the `codorq-reviewer` loop, with PR specifics:

- Inspect only your assigned scope unless a cross-scope blocker is obvious.
- Review against the acceptance criteria, the changed files in scope, the test plan, and regression/operational risk.
- Severity is used consistently across a PR review: `critical` unsafe to merge; `high` likely bug, data loss, broken build, or serious regression; `medium` material maintainability, UX, or edge-case issue; `low` minor cleanup or clarity. Each actionable finding carries why it matters plus a proposed fix or required validation.

## Synthesis Protocol

The lead consolidates once all child reviews finish:

1. Deduplicate overlapping findings and separate blockers from non-blockers.
2. Identify unresolved questions.
3. Summarize the checks agents actually ran, then state missing checks and residual risk.
4. Refresh the operator briefing so the whole picture sits in one place.
5. Produce the PR-ready final comment as a **draft** and present it with the briefing and findings. The final recommendation is `approve`, `approve with risk`, or `request changes`.
6. Do not mark the summary task done until findings are routed, the recommendation is recorded, and the operator has explicitly approved publication.

## Suggested Summary Task Template

Title: `PR review: <repo> <PR number or branch>`

Description:
```text
Review PR <url> for <repo>.
Base: <base>
Head: <head>
Goal: produce structured Codorq findings and a consolidated PR review recommendation.
```

Acceptance criteria:
- PR metadata captured in task metadata.
- At least two independent scoped review tasks created when two reviewers are available.
- Findings recorded through structured Codorq review findings.
- Final consolidated recommendation recorded on the summary task.

Test plan:
- Verify each child review task has findings or an explicit pass verdict.
- Verify final synthesis covers blockers, non-blockers, test gaps, and residual risk.
- Verify no review task relies only on terminal chat for its verdict.

## Missing First-Class Support

Track implementation work for: provider integrations for GitHub, GitLab, and Bitbucket (automated diff/metadata ingestion beyond URL parsing); automatic scope splitting by file ownership or changed-file groups; final PR comment generation; optional inline comment export from findings; and a PR review status dashboard.

## Related Skills

- `codorq-reviewer` for the review loop and findings contract
- `codorq-lead` for routing and synthesis
- `multi-agent-plan-execution` for lead-driven multi-agent execution
- `codorq-qa` when PR validation includes running checks after review
