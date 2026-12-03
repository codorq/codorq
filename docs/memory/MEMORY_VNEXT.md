# Codorq Memory vNext

This document captures the next-step design direction for the Codorq memory system.

It focuses only on memory.
It does not redefine task state, review state, QA state, or workspace execution rules.

## 1. Design Goals

Codorq memory should become more useful without turning into a second task system.

The goals are:
- keep task, review, and QA data as the operational source of truth
- make memory easier to search and load at startup
- reduce repeated explanation across sessions and agent families
- retain provenance for every durable memory entry
- detect contradictions before they become operator-facing confusion

## 2. Core Terms

Codorq should use its own terminology.

Recommended terms:
- `scope`
  The broad memory container.
  Examples: `repo`, `global`, `preferences`, `lessons`, `session`, `collaboration`
- `memoryType`
  The type of durable knowledge captured from activity
- `topic`
  The concrete subject area inside a scope
- `sourceRef`
  A pointer back to the original source record

Recommended brief types:
- `workspace brief`
- `role brief`
- `agent brief`

Recommended validation term:
- `memory consistency checks`

## 3. Memory Model

Codorq already has `scope`.
Memory vNext should add a second indexing layer on top of that instead of replacing it.

### Existing scope model

Current scopes include:
- `repo`
- `global`
- `preferences`
- `insights`
- `lessons`
- `session`
- `collaboration`

These should remain valid.
For agent-facing MCP input, `user` may be accepted as a friendly alias for `preferences`,
but stored scope values should stay canonical.

### New classification fields

Each memory entry should gradually support:
- `memoryType`
- `topic`
- `sourceRef`
- `confidence`

Suggested `memoryType` values:
- `decision`
- `event`
- `finding`
- `qa`
- `lesson`
- `preference`
- `spec`
- `status`
- `risk`

Suggested `topic` examples:
- `auth-migration`
- `workspace-roster`
- `qa-flaky-login`
- `review-gate-rules`

Suggested `sourceRef` structure:

```json
{
  "kind": "task",
  "id": "task_123",
  "path": "/src/web/server.ts",
  "line": 412
}
```

`sourceRef.kind` should support at least:
- `task`
- `review_finding`
- `qa_result`
- `session`
- `channel_message`
- `memory_doc`

Suggested `confidence` levels:
- `low`
- `medium`
- `high`

## 4. Separation Of Concerns

Memory must not replace operational state.

Keep these boundaries:
- tasks and typed summary-workflow records remain the source of truth for workflow state
- review findings remain the source of truth for review issues
- QA results remain the source of truth for validation outcomes
- memory stores curated recall, durable lessons, decisions, and summarized continuity

Good memory entries:
- why a decision was made
- what repeatedly breaks in a repo
- user preferences that affect future work
- architecture constraints that should be loaded early

Bad memory entries:
- duplicating the full task graph
- duplicating the canonical review backlog
- duplicating transient channel chatter without curation

## 5. Retrieval Model

Retrieval should become layered.

Recommended retrieval order:
1. filter by `scope`
2. narrow by `memoryType`
3. narrow by `topic`
4. rank by semantic and keyword relevance
5. prefer entries with stronger `confidence` and valid `sourceRef`

This means Codorq should stop treating all memory as one flat bucket.

### Suggested retrieval strategy

For example:
- a lead starting work in one workspace should first query `scope=repo`
- then prioritize `memoryType=decision|risk|status|lesson`
- then narrow by relevant `topic`
- only then fall back to broad semantic search

## 6. Briefs

Agents should not load raw memory dumps by default.

Codorq should generate short curated briefs.

### Workspace brief

Purpose:
- fast startup context for any agent entering a workspace

Contents:
- workspace identity
- current summary task
- current workflow phase
- lead identity
- active blockers
- open high-severity findings
- latest QA state
- key durable decisions

Target size:
- approximately 80 to 200 tokens

### Role brief

Purpose:
- load the recurring context for a role in the active workspace

Examples:
- `lead`
  blockers, approvals needed, open reviews, release readiness
- `reviewer`
  open review tasks, known risk areas, recurring defect patterns
- `qa`
  failing checks, active test strategy, flaky areas
- `dev`
  active implementation constraints, coding conventions, known traps

### Agent brief

Purpose:
- load what one specific agent instance most needs to know right now

Contents:
- assigned work
- pending handoffs
- recent findings involving that agent's work
- relevant lessons and preferences

In Codorq this should stay tied to:
- the registered `agentId`
- the active workspace
- assigned and role-matched work already visible in operational state

## 7. Role Diaries

Codorq should maintain role-shaped durable memory streams.

Suggested diaries:
- `lead diary`
- `reviewer diary`
- `qa diary`
- `dev diary`

These are not separate operational systems.
They are curated lenses on reusable memory.

Typical examples:
- lead diary: planning mistakes, coordination bottlenecks, release lessons
- reviewer diary: recurring bug patterns, weak areas, documentation gaps
- QA diary: flaky test clusters, brittle environments, regression themes
- dev diary: repository conventions, tool quirks, infrastructure gotchas

## 8. Memory Consistency Checks

Codorq should detect contradictions between durable memory and current operational state.

Examples of checks:
- memory says a plan is approved, but planning child tasks are incomplete
- memory says a task passed QA, but the latest QA result is failing
- memory stores one architecture choice while newer findings show a replacement choice
- memory stores one owner or lead while workspace state shows another
- memory repeats a stale fact that was superseded

Recommended outcomes:
- mark one memory entry as stale
- suggest a superseding memory entry
- flag the contradiction in UI
- lower confidence when provenance is weak

This should be called `memory consistency checks`, not contradiction scoring.

The first practical slice should be deterministic and workspace-driven, for example:
- plan approved while planning child tasks are still incomplete
- execution released before plan approval
- `qa_failed` task state while the latest QA result is `pass`
- `done` task with open high-severity findings

## 9. Migration Strategy

Do not do a big-bang migration.

Recommended order:

### Phase 1

Add optional metadata to curated memory records:
- `memoryType`
- `topic`
- `sourceRef`
- `confidence`

Start with new writes only.

### Phase 2

Add generated briefs:
- `workspace brief`
- `role brief`
- `agent brief`

Expose them through MCP and UI.

### Phase 3

Add `memory consistency checks`.

Start with simple deterministic checks against:
- tasks
- review findings
- QA results
- workspace lead state

### Phase 4

Improve retrieval with:
- topic-aware narrowing
- stronger ranking by provenance and confidence
- role diary views

## 10. MCP Surface

Recommended future additions:
- `workspace_brief_get`
- `role_brief_get`
- `agent_brief_get`
- `memory_note_v2`
- `workspace_consistency_check`
  - keep `memory_consistency_check` as a compatibility alias during transition

Existing tools can remain and gradually accept richer metadata.

## 11. UI Surface

Recommended future UI additions:
- memory filters by `memoryType`
- memory filters by `topic`
- visible provenance for each memory entry
- brief panels for workspace, role, and agent
- consistency warnings where durable memory conflicts with operational truth

## 12. Recommended First Slice

The most pragmatic first implementation slice is:
1. keep existing scopes unchanged
2. extend curated memory with `memoryType`, `topic`, `sourceRef`, and `confidence`
3. add one `workspace brief`
4. add one simple consistency check against planning approval and QA state

That is enough to make memory meaningfully more useful without destabilizing the rest of Codorq.

The Memory Phase 1 Plan (`docs/memory/MEMORY_PHASE1_PLAN.md` in the development repository) describes the concrete first implementation slice.
