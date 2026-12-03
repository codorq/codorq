# Codorq Memory System Guide

This document explains how Codorq memory is organized, what works with only the MCP server installed, what improves when agents actively check in with Codorq, and what the full memory distillation model is meant to provide.

## Purpose

Codorq memory exists to keep useful context alive across agent sessions, terminal panes, model families, and workspaces.

The goal is not to store every token from every conversation. The goal is to preserve the parts that help future agents work better:

- durable operator preferences
- workspace decisions
- reusable lessons
- task handoffs
- blockers and next steps
- review and QA evidence
- facts that should survive session loss, context compaction, stale agents, or machine restarts

Codorq should be treated as the source of truth for collaboration state. Memory is one part of that runtime, alongside tasks, review findings, QA results, channels, workspace briefs, and the operator UI.

## Core Concepts

### Raw Capture

Raw capture is the first layer. It records what happened or what an agent explicitly wrote down:

- `memory_flush` for session notes and checkpoints
- `memory_post_status` for collaboration updates
- `capture_checkpoint` for workspace continuity
- `save_memory` for session-level records
- `save_lesson` for reusable lessons
- `memory_upsert` for stable keyed preferences or configuration

Raw capture should be cheap and frequent. It does not need to be perfect. It provides evidence for later review and distillation.

### Accepted Memory

Accepted memory is memory that agents are expected to trust during future work. Examples:

- "This repo uses no semicolons in TypeScript."
- "Channel transport is optional; MCP task state is authoritative."
- "Do not route work to invisible stale agents."
- "This workspace prefers task title plus task id in operator summaries."

Accepted memory should have scope, provenance, and enough context to avoid becoming vague advice.

### Distillation

Distillation is a curation pass over captured material. It should propose cleaner long-term memory without silently rewriting accepted memory.

A distill run should:

- read raw memory, task events, briefs, findings, QA results, and handoffs
- identify durable lessons, decisions, stale entries, and contradictions
- produce reviewable candidates
- let a lead or operator accept, reject, merge, or archive proposals

Distillation is deliberately different from raw capture. Capture records evidence. Distillation turns evidence into durable knowledge.

## Memory Scopes

### Workspace Visibility Rules

Workspace-scoped memory views and searches must only show repo, project, session, or project-tagged compatibility memory whose `projectPath` belongs to one of the selected workspace paths. Matching is exact or a child path (`<workspace>/...`), so sibling paths such as `/tmp/ws1` and `/tmp/ws10` do not overlap. Repo/project memory from another workspace path is excluded rather than mixed into results.

Global, preferences, and lessons memory may appear in workspace context only when it is cross-workspace and clearly labelled as global context. Search and API responses include scope and path metadata so the UI can explain why each memory record is visible.


Codorq memory uses scopes so facts do not leak into the wrong place.

The runtime has four canonical collaboration scopes:

| Scope | Use |
| --- | --- |
| `global` | Rules and lessons that apply across all workspaces and agent families |
| `family` | Agent-family-specific behavior, for example Codex, Claude, Antigravity, or OpenCode workflow lessons |
| `workspace` | Project-local context, operator decisions, architecture notes, and active delivery continuity |
| `task` | Fine-grained task handoffs, blockers, evidence, and next steps |

For compatibility with older markdown memory and MCP callers, the tool schema also accepts:

| Compatibility scope | Current treatment |
| --- | --- |
| `repo` | Workspace-equivalent project memory, usually with `projectPath` |
| `preferences` | Stable keyed preferences; indexed as `memoryType=preference` |
| `insights` | Observations; indexed as `memoryType=insight` |
| `lessons` | Reusable lessons; indexed as `memoryType=lesson` |
| `session` | Session continuity; treated as task-level continuity |
| `collaboration` | Status and workflow coordination; indexed as `memoryType=status` unless specified |

For operator-facing MCP input, `user` is a convenience alias for `preferences`. The runtime
normalizes it before validation; stored memory rows and markdown metadata use `preferences`.

New capture should prefer the four canonical scopes unless it is intentionally writing a compatibility surface. New markdown writes include `memoryType` metadata. If a caller omits it, Codorq infers a conservative type from `memoryType`, legacy `type`, and `scope` metadata so new `memory_docs` rows are not left untyped. Compatibility scope writes that include `projectPath` are stored in `memory/<scope>/<base64url(projectPath)>.md` and index with that project path instead of falling through to `memory/global/index.md`.

Read order is broad to narrow:

1. global
2. family
3. workspace
4. task and active briefs

Lower scopes override higher scopes inside their context. A workspace preference can override a global default for that workspace, but it should not change other workspaces.

Higher-scope writes from distillation are planned to be conflict-gated. Today, public memory candidate tools support explicit review and curated-memory apply; the future distill gate must prevent a workspace distill from silently overwriting a global rule when it conflicts with existing global memory.

Daily task memory is append-only. `memory_get daily.md` is a read alias for `memory/task/<today>.md`, but reads and setup do not create empty `# Task Activity` files. A task memory file is created only when a writer appends non-empty content.

The curated bootstrap layer is separate from append streams. Curated global memory lives at
`memory/curated/global.md`; curated workspace memory lives at
`memory/curated/workspace/<project-key>/index.md`. `workspace_bootstrap` injects only these curated
index documents with a utilization header (`budgetChars`, `usedChars`, utilization, entries). If a
curated document is over its configured hard budget (`CODORQ_CURATED_MEMORY_BUDGET_CHARS`, default
8000), bootstrap injects an over-budget diagnostic and a `memory_get` path instead of silently
truncating content. Topic sub-documents can be referenced from the curated index and loaded on
demand with `memory_get`; they are not injected automatically.

Promotion into curated memory comes from an accepted memory candidate. Public MCP tools support the
minimal review loop: `memory_candidate_create`, `memory_candidate_list`, `memory_candidate_get`, and
`memory_candidate_update`. Accepting a candidate with a reviewed `curatedTarget` writes curated memory
and records the applied path on the candidate. Rejecting preserves the audit state without writing
curated memory. Agent-callable `memory_upsert` with `curated=true` still requires
`sourceRef={ kind: "memory_candidate", id: ... }` pointing at an already accepted candidate, and the
requested key/value/scope must match the candidate's reviewed `metadata.curatedTarget` and summary.
Ordinary callers cannot reuse an accepted candidate id as a bearer token for unrelated curated writes.
Writes that would exceed the budget, including the injected utilization header, fail and list current
entry keys so the writer must consolidate or replace existing entries.

Legacy rows remain. The runtime may still contain untyped historical `memory_docs` and old compatibility scopes. Backfill or archival of those rows is a data migration and must be operator-approved before live mutation.

## Operating Levels

Codorq memory should be useful at several adoption levels.

### Level 0: MCP Installed, No Active Codorq Workflow

This is the lowest-friction mode. The MCP server is installed and available, but the operator is not actively using `c`, task orchestration, or the web UI.

What works:

- agents can call memory tools directly when they know to do so
- `search_memory` can retrieve previous sessions and markdown memory
- `save_lesson`, `memory_upsert`, and `memory_flush` can persist durable facts
- installed skills can instruct agents to use memory correctly

What is limited:

- no automatic task routing
- no reliable heartbeat or session lifecycle tracking
- no guarantee that agents will checkpoint before exit
- no lead loop keeping memory fresh
- no scheduled distillation unless separately configured

Use this level when Codorq is acting mainly as a durable memory MCP.

### Level 1: Agent Check-In With `c`

At this level agents use Codorq check-ins. A `c` prompt tells the agent to inspect its Codorq state and continue from the runtime source of truth.

What improves:

- agents load assigned work from `workspace_my_work`
- in-progress tasks can resume after context loss
- handoffs and blockers are visible in task state
- memory writes can be linked to workspace and task context
- lead/reviewer/QA roles can follow shared workflow rules

What is still manual:

- the operator may need to type `c`
- agents may not check in unless prompted
- session-end capture still depends on hooks being installed and working
- distillation is not automatic by default

This is the practical minimum for multi-agent Codorq work.

### Level 2: Full Workspace Runtime

This is the intended Codorq operating mode.

What is active:

- registered agents with roles
- workspace task graph
- review findings
- QA results
- living briefs
- terminal/session bindings
- operator UI
- memory capture at key lifecycle events
- structured handoffs
- lead-managed routing

Memory benefits:

- memory entries are tied to tasks, agents, and workspaces
- task state and briefs carry continuity even when chat context is lost
- review and QA evidence becomes part of the long-term record
- stale agents and abandoned work can be recovered with context
- the operator can inspect what happened without reading every pane

This is the level where memory becomes part of the collaboration runtime, not just a search box.

### Level 3: Capture And Distillation

This level adds systematic curation.

What is added:

- current reviewable memory candidates instead of direct unreviewed promotion
- planned canonical capture runner for session end, pre-compact, manual clear, context overflow, and stale recovery
- planned distill runs that propose lessons, decisions, and cleanup
- planned conflict detection for global/family memory
- operator or lead review before applying sensitive memory updates
- planned scheduled or manual distill runs

Default posture:

- scheduled distillation should be disabled by default
- review should be required by default
- global writes should require operator approval when they conflict with accepted memory
- distill-derived memory should not reinforce itself without fresh non-distill evidence

This level is the target for "distilled memory".

## What Gets Captured

Useful memory should come from multiple sources:

- agent-authored checkpoints
- task status transitions
- summary-task living briefs
- review findings
- QA results
- channel handoffs
- operator decisions
- session-end hooks
- pre-compaction notes
- stale recovery notes

Codorq should prefer structured evidence over broad transcript dumps. Full transcripts can be useful for audit, but they should not be the primary memory surface.

## What Distillation Produces

A distill run should produce candidates such as:

- reusable lessons
- stable preferences
- workspace decisions
- task-continuity notes
- outdated-memory cleanup suggestions
- contradictions requiring operator review
- documentation or skill update suggestions

Each candidate should include:

- scope
- topic or key
- confidence
- source evidence
- source workspace and task
- originating agent family and session when available
- recommended action
- status: candidate, accepted, rejected, superseded, or expired

Accepted candidates should keep provenance so future operators can answer: "Why does Codorq believe this?"

## Advantages

### Better Continuity

Agents can resume from task state, briefs, and memory instead of relying on fragile chat context.

### Less Repeated Explanation

Operator preferences and repo-specific lessons can persist across sessions and model families.

### Safer Long-Term Knowledge

Distillation creates reviewable proposals instead of silently turning transient observations into permanent rules.

### Cross-Agent Learning

A lesson learned by one family can become available to others when it is promoted to the right scope.

### Better Debugging

Memory tied to tasks, findings, QA, and terminal sessions gives the operator a traceable explanation of what happened.

### Lower Token Waste

Agents can load relevant distilled memory and briefs instead of replaying long histories.

## Risks And Controls

### Memory Drift

Risk: a distill run summarizes a previous distill, creating self-reinforcing claims.

Control: prefer non-distill evidence, track generations, and block promotion when evidence is only distill-derived for too long.

### Wrong Scope

Risk: a workspace-specific preference becomes a global rule.

Control: require scope metadata and gate global/family promotion.

### Stale Memory

Risk: old decisions remain active after the system changes.

Control: support supersede, expire, and archive actions.

### Silent Capture Failure

Risk: hooks fail during shutdown and no one notices.

Control: write capture failure logs outside suppressed terminal output and surface them in status checks.

### Over-Automation

Risk: scheduled distillation or scheduled prompts change system behavior unexpectedly.

Control: defaults off, explicit opt-in, visible scheduler state, audit logs, and pause/drain integration.

## Current State

Already present:

- MCP memory tools: search, save, flush, lesson, upsert, status, checkpoint
- workspace/task/review/QA state that can feed memory
- markdown memory files plus database-backed memory
- semantic search support
- memory scope and distillation design documents
- initial distill CLI terminology work in progress

In progress or recently implemented:

- user-facing terminology migration from the legacy memory-synthesis names to `distill`/`distillation`
- schema-sync hardening for memory-related runtime columns
- stable logical agent names for better provenance and operator clarity
- directory-backed canonical memory layout for `global`, `family`, `workspace`, and `task`
- typed markdown memory writes with compatibility inference for legacy `scope` and `type` metadata
- non-mutating daily task memory reads; empty task activity stubs are no longer created by setup or reads

Still planned:

- canonical capture runner across all lifecycle triggers
- operator-facing triage UI for reviewable memory candidates
- distill-run staged result model
- distill review UI
- scheduled distillation, disabled by default
- global/family conflict review flow
- semantic drift controls for distill-derived memory
- operator-gated backfill or archival for legacy untyped `memory_docs`

## Recommended Defaults

For a normal installation:

- memory tools enabled
- capture tools available
- scheduled distillation disabled
- distill review required
- global/family promotion gated
- compatibility aliases accepted internally
- user-facing terminology uses `distill`

For an advanced workspace:

- check-in workflow active
- session-end capture hooks installed
- pre-compaction capture enabled
- lead/reviewer/QA roles registered
- periodic distillation opt-in
- operator review for global scope
- workspace lead review for family/workspace scope

## Practical Operator Model

If you only install the MCP server, Codorq can remember things when agents use the memory tools.

If agents also use `c`, Codorq can coordinate ongoing work and memory becomes contextual.

If the full runtime is active, Codorq can preserve work across agent churn, review cycles, QA, terminal sessions, and operator pauses.

If distillation is enabled, Codorq can turn noisy session evidence into durable, reviewable knowledge.

That is the intended progression: memory tools first, then workflow continuity, then curated long-term knowledge.

## Related Documents

- `docs/memory/MEMORY_SCOPE_CONTRACT.md` defines scope, precedence, conflict handling, and retention.
- `docs/memory/MEMORY_DISTILLATION_PLAN.md` defines the capture, candidate, distillation, apply, and scheduling implementation plan.
- `docs/memory/MEMORY_VNEXT.md` tracks broader memory roadmap work.
