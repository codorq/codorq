# PR Review Example (Organizer + Reviewers)

Use this template for multi-agent review dispatch and synthesis.

## Organizer prompt template

```text
You are organizer for PR #<ID>.

Required reviewers: claude, codex, antigravity.

Do now:
1) Create or update task list: code-review::repo-<repo>.
2) Ensure tasks exist:
   - Claude full review (PR #<ID>)
   - Codex full review (PR #<ID>)
   - Antigravity full review (PR #<ID>)
   - Organizer synthesis (PR #<ID>)
3) Dispatch assignment packet to each reviewer.
4) Require durable ACK marker:
   [PR<ID>][ACK][<agent>] set task to in_progress
5) Require durable DONE marker:
   [PR<ID>][DONE][<agent>] report=<absolute_path>
6) Wait until all required DONE markers exist.
7) Produce final synthesis:
   - findings first
   - ordered by severity
   - deduplicated across reviewers
   - merge recommendation
```

## Reviewer prompt template

```text
You are reviewer for PR #<ID>.

Do now:
1) Set your assigned task to in_progress.
2) Post durable ACK marker:
   [PR<ID>][ACK][<agent>] set task to in_progress
3) Run full review on PR #<ID>.
4) Report each finding with:
   - severity
   - file:line
   - issue
   - proposed fix
   - missing test
5) Save report to an absolute path.
6) Post durable DONE marker:
   [PR<ID>][DONE][<agent>] report=<absolute_path>
7) Set your task to done.
```

## Organizer synthesis output contract

Final synthesis should contain:

1. Findings (primary section):
   - sorted by severity (`critical`, `high`, `medium`, `low`)
   - include source reviewer(s) for each finding
2. Open questions/assumptions.
3. Merge recommendation:
   - `block` or `can merge with follow-ups`
4. Follow-up tasks (if any).

If no findings:

- explicitly state no findings
- include residual risk/testing gaps
