# Compact / Resume Continuity Example

This is a presentation-support example based on a real Codorq runtime incident from 2026-05-20.

It is intentionally not a full transcript. The point is to show what Codorq keeps durable when a terminal session is compacted, expires, or re-registers, and how the next agent turn can continue from state instead of reconstructing work from chat history.

Interactive reveal version:

- [`codorq-compact-resume-session-example.html`](./codorq-compact-resume-session-example.html)

## Session Chosen

Workspace:

- `codorq-runtime`

Task:

- `Release fix: preserve direct task assignments across agent re-register` (`9c7e15e5-2e77-43ed-8f68-08502e81e4f4`)

Related lifecycle finding:

- `Resume still recycles the immutable agent id` (`34965ae2-107f-4205-9b22-9d44ff8e65fd`)

Agents involved:

- `agent-runtime-279` reviewed the release fix.
- `codex-codorq-runtime-37` performed final QA.
- `codex-codorq-runtime-32` acted as lead and patched the follow-up documentation issue.

## What Happened

The release auditor session resumed after waiting/stale state and reported that it received a new backend id. There was no clean exit. From the operator point of view, this looked like the same terminal worker returning after a pause or compact-style boundary, but Codorq saw identity churn.

The release fix task captured the incident directly in task metadata:

```text
relatedIncident:
Release auditor agent re-registered from agent-runtime-278
to agent-runtime-279 after waiting/stale resume and reported:
"resume issued new id again". There was no clean exit; operator simply
resumed/check-in with c.

expectedBehavior:
Stale wait + c/re-register without clean exit must reclaim the same backend
agent id when continuity is explicit. If a successor id is minted anyway,
direct assignments must remain visible or be safely transferred.
```

This is the key presentation point: the important context was not only in the terminal transcript. It was moved into the task record, finding, review note, QA note, and release evidence.

## Durable State Before The Boundary

The work had an explicit task contract:

```text
title:
Release fix: preserve direct task assignments across agent re-register

priority:
P0 / canonical priority 0

acceptanceCriteria:
MCP agent_register is idempotent for an already-bound same-workspace/family
runtime session, including stale active sessions. Expired/transport_dead
bound sessions still reclaim through warmStartFrom. Cold registration without
a bound runtime session still mints a fresh id.

testPlan:
Verify typecheck, build, web build, full test suite, focused warm-restart and
session-recovery tests, git diff cleanliness, and changelog coverage for the
P0 / priority 0..4 contract.
```

It also had implementation evidence:

```text
changedFiles:
- src/mcp/server.ts
- src/core/service.ts
- tests/mcp-agent-register-auto-warm-start.test.ts
- tests/mcp-session-recovery.test.ts
- tests/task-dependency-cycle.test.ts
- tests/postgres-task-get.test.ts

evidence:
- focused warm-restart tests passed
- typecheck passed
- build passed
- web build passed
- full test suite passed
- CHANGELOG mentioned P0 / priority 0..4
```

## What The Resumed Agent Could Load

After compact/re-register/resume, a new or returning agent did not need the old chat window. It could load:

1. Workspace context from `workspace_my_work` / `workspace_bootstrap`.
2. The assigned task record for `Release fix: preserve direct task assignments across agent re-register` (`9c7e15e5-2e77-43ed-8f68-08502e81e4f4`).
3. The related lifecycle finding `Resume still recycles the immutable agent id` (`34965ae2-107f-4205-9b22-9d44ff8e65fd`).
4. Review metadata from `agent-runtime-279`.
5. QA history from `codex-codorq-runtime-37`.
6. Workspace memory and lessons about lead identity reclaim, task direct-assignment metadata, and stale assignment recovery.

The reconstructed working statement is short and enough to continue:

```text
I am continuing the P0 release fix for agent re-register continuity.
The implementation is already reviewed, but QA found one stale docs issue:
docs/agents/ROLE_GUIDES.md still described the old priority 1..5 model.
Fix that docs mismatch, rerun the targeted checks, then send the task back
to QA.
```

No transcript replay is required.

## Review And QA Trail

The first QA run failed even though the code gates were green:

```text
QA result:
fail

failingCheck:
docs/agents/ROLE_GUIDES.md still says priority uses a 1..5 scale where 5 is highest.
This conflicts with the release contract: canonical priority is 0..4, with
P0 / priority 0 highest urgency.
```

The lead then patched the docs issue and routed it back through QA. The final QA run passed:

```text
QA result:
pass

executedChecks:
- docs/agents/ROLE_GUIDES.md now says canonical 0..4 scale
- stale priority wording scan is clean
- positive priority contract scan is consistent
- git diff --check passes

notes:
Finding is fixed. The release priority wording now matches the canonical
0..4 / P0-highest model.
```

The task ended as:

```text
status:
done

final transition:
qa_in_progress -> done

actor:
codex-codorq-runtime-37
```

## What Memory Adds

Raw task state explains the work. Memory makes the recovery reusable.

Useful memory inputs from this session:

- The operator-observed incident: stale wait plus `c` should preserve continuity when there was no clean exit.
- The finding: immutable backend id semantics still need a stronger fix in the broader identity model.
- The release lesson: priority labels are operator-facing, so docs/templates/skills must be updated whenever the contract changes.
- The QA evidence: executable tests can be green while documentation is still release-blocking.

Distillation can later propose durable memory such as:

```text
scope: repo
topic: codorq-runtime/session-continuity
candidate:
When an agent returns from stale wait or compact-style interruption without a
clean exit, treat it as continuity first. Re-register should preserve or bridge
direct task assignments, and QA must verify both code behavior and operator
docs.
```

And:

```text
scope: repo
topic: codorq-runtime/release-checks
candidate:
Runtime contract changes are not release-ready until role guides, skills,
tools reference, changelog, and operator-facing docs agree. Passing code tests
alone is not sufficient.
```

Those are proposals. They should be reviewed and accepted explicitly; distillation should not silently rewrite accepted memory.

## How To Present It

Use the example in three beats:

1. **Before compact/resume:** show the task title, acceptance criteria, evidence, and related finding.
2. **After compact/resume:** show that a returning agent can reconstruct the next action from task state, review notes, QA results, and memory highlights.
3. **After distillation:** show how noisy session evidence becomes a small number of reusable lessons, still gated by review.

One-line takeaway:

```text
Compact is no longer a cliff: the useful state is already outside the chat
window, attached to the workspace, task, findings, QA, and memory candidates.
```
