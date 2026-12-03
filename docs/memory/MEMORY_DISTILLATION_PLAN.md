# Memory Capture And Distillation Plan

This plan defines how Codorq should preserve useful context at session boundaries and later curate that context into better long-term memory.

## Problem

Codorq already has task state, living summary-task briefs, memory docs, channel history, and semantic indexing. The weak point is lifecycle capture:

- session-end hooks can look like simple presence cleanup even when checkpointing happens deeper in a helper script
- current checkpointing is mostly deterministic task-state digestion, not agent-authored session reflection
- pre-compact, clear, session-end, stale recovery, and context overflow do not yet share one clear capture contract
- broad reusable lessons, workspace-local facts, and task-continuity notes can blur together
- semantic/vector recall exists, but should support the canonical memory surfaces instead of becoming the source of truth
- silent capture failures are easy to miss when hook scripts suppress stdio during shutdown

## Claude Dreams Reference

Claude Dreams are a useful external reference for this design. Codorq deliberately uses the term
distillation for its own product surface.

- a distill is an asynchronous job
- inputs are an existing memory store and optionally up to 100 past sessions
- the distill produces a separate output memory store
- the input memory store is not modified
- the output can be reviewed, used, discarded, or archived
- the distill session can be inspected while it runs

Reference: https://platform.claude.com/docs/en/managed-agents/distillations

The most important principle for Codorq is not the exact API. It is the reviewable-output model: a distill should propose a curated memory result without silently rewriting the existing memory.

## Target Model

Codorq should use four layers.

### 1. Capture Layer

Capture should run through one canonical runner, for example:

```bash
codorq capture-run --trigger session_end --agent-family claude --session <sessionId>
```

The shell hooks may remain family-specific wrappers, but they should delegate to the same capture contract. Capture should run for:

- `pre_compact`
- `session_end`
- `manual_clear`
- `context_overflow`
- `stale_recovery`
- explicit operator checkpoint

Each capture should produce structured records for:

- recent progress
- blockers
- handoffs
- immediate next steps
- task/workspace continuity
- agent-authored session reflection when available
- candidate lessons or decisions
- candidate workspace-specific facts
- candidate family-specific behavior lessons

The initial implementation may derive most fields from task events. Later implementations should also ingest transcript summaries from agent-local logs where available.

Trigger coverage should be explicit:

- `pre_compact`: currently covered by the pre-compact/pre-compress helper path; should move onto the shared capture runner
- `session_end`: currently covered by `scripts/session-end-capture.mjs`
- `manual_clear`: pending; wire where an agent family exposes a clear/reset event
- `context_overflow`: pending; wire from compaction-blocked or context-pressure events where available
- `stale_recovery`: pending; wire from bootstrap/rejoin paths when Codorq detects an abandoned in-progress task or stale presence
- `operator`: manual checkpoint command, such as `capture-checkpoint`

If the caller suppresses stdio because it is running during shutdown, capture failures must still be visible. Write structured failure logs under `~/.codorq/logs/capture/`, rotate them, and include `trigger`, `agentFamily`, `agentId`, `workspaceId`, `sessionId`, exit code, and stderr summary.

### 2. Candidate Layer

Capture output should not immediately become long-term truth. It should land as reviewable candidates.

Recommended candidate fields:

- `id`
- `createdAt`
- `source`: `session_end`, `pre_compact`, `manual_clear`, `context_overflow`, `distill`
- `sourceSessionId`
- `agentFamily`
- `agentId`
- `workspaceId`
- `taskId`
- `scope`: `global`, `workspace`, `task`, `agent_family`
- `candidateType`: `continuity`, `lesson`, `decision`, `preference`, `skill`, `risk`, `context`
- `confidence`
- `summary`
- `evidenceRefs`
- `recommendedTransition`: `accept`, `reject`, `supersede`, `expire`
- `status`: `candidate`, `accepted`, `rejected`, `superseded`, `expired`
- `supersedesCandidateId`
- `supersedesMemoryRef`
- `decidedBy`
- `decidedAt`
- `appliedMemoryRefs`

`status` is the source of truth. `recommendedTransition` is only a suggestion for the next review action and must not be treated as an independent lifecycle state. `applied` should be derived from accepted memory writes that reference the candidate id, not stored as a competing status.

Every accepted candidate should keep provenance:

- original capture source
- source session and task references where available
- distill run id if the candidate was created or transformed by distillation
- upstream candidate or memory refs used as evidence

### 3. Distillation Layer

Distillation should be a scheduled or manual curation process.

Inputs:

- candidates since the last successful distill
- latest summary-task briefs
- task events and status transitions
- review findings and QA results
- channel handoffs
- existing accepted memory docs
- semantic retrieval over relevant accepted memory docs, subject to drift controls

Outputs:

- one staged distill result per run
- proposed global memory updates
- proposed workspace memory updates
- proposed task-continuity updates
- duplicate/stale/contradicted memory notes to supersede
- proposed skill or documentation improvements
- embedding/indexing work items for accepted outputs

The distill run must not mutate accepted memory directly. It should create a reviewable result that a lead or operator can apply. The release-minimum public path is MCP-based: use `memory_candidate_create` to stage a proposal, `memory_candidate_list` / `memory_candidate_get` to review it, and `memory_candidate_update` to accept or reject it. Accepting a candidate with `curatedTarget` writes curated memory and records the applied memory path; rejecting leaves the candidate as audit evidence without writing curated memory.

Distillation must avoid self-reinforcing memory drift:

- semantic retrieval should prefer non-distill sources
- distill-derived memory should be excluded unless it is older than a configured generation delay or explicitly requested
- promotion should be refused when all evidence is distill-derived for more than two generations without fresh non-distill evidence
- each accepted memory entry should record enough provenance to trace the distill chain back to original session, task, review, QA, or operator evidence
- report a metric for accepted memory whose only evidence is prior distill output

### 4. Apply And Index Layer

Applying a distill result should be explicit.

Possible apply actions:

- write `memory_upsert` for stable preferences, policies, and reusable facts
- write `save_lesson` for lessons and decisions
- update active summary-task living briefs for workspace-local continuity
- post `memory_post_status` for handovers and milestones
- archive or supersede stale memory entries
- enqueue semantic indexing for accepted memory docs and briefs

Semantic indexing should remain support infrastructure. Startup and task execution should read structured task state and briefs first, then use semantic search when a question needs broader recall.

### 5. Scope Contract

Memory scope must be deterministic so global, family, workspace, and task memories do not conflict silently.

Recommended storage/read model:

- global memory: `~/.codorq/memory/global/`
- family memory: `~/.codorq/memory/family/<family>/`
- workspace memory: the workspace-scoped Codorq memory area
- task memory: workspace memory with a task id reference

Recommended bootstrap read order:

- global memory
- family memory for the current agent family
- workspace memory
- task memory and active task briefs

Lower scopes may override higher scopes for execution inside that scope. Higher-scope distill writes are planned to be stricter: if a workspace distill proposes a global or family memory update that contradicts an accepted entry, Codorq should create a conflict candidate and require lead or operator approval instead of auto-applying it.

Global and family memories should survive workspace deletion. They should retain `sourceWorkspaceId`, `sourceTaskId`, and source evidence refs so later review can trace where the rule came from.

## Scheduling

Recommended configuration:

- `CODORQ_DISTILL_ENABLED=false` by default
- `CODORQ_DISTILL_SCHEDULE=02:30`
- `CODORQ_DISTILL_TIMEZONE=local`
- `CODORQ_DISTILL_SCOPE=workspace`
- `CODORQ_DISTILL_AGENT_FAMILIES=claude,codex,antigravity,opencode`
- `CODORQ_DISTILL_MAX_SESSIONS=100`
- `CODORQ_DISTILL_REQUIRE_REVIEW=true`
- `CODORQ_DISTILL_AGENT=claude`
- `CODORQ_DISTILL_COMMAND`

`CODORQ_DISTILL_COMMAND` should override `CODORQ_DISTILL_AGENT` or `CODORQ_DISTILL_AGENT_FAMILIES`. If both command and agent settings are present, log a warning and use the explicit command. This makes custom local model runners possible without ambiguous dispatch.

Recommended run modes:

- global nightly distill: curates cross-workspace lessons and preferences
- workspace nightly distill: curates active workspace context and task continuity
- manual distill: operator-triggered curation for one workspace, task, or agent family

The scheduler should stay outside the MCP request path. A normal cron, launchd, systemd timer, or container scheduler should invoke a Codorq CLI entrypoint once per configured window.

Missed-run and overlap policy:

- use a lock file under `~/.codorq/locks/distill-<scope>-<workspaceId>.lock`
- skip a scheduled run if another distill for the same scope is active
- if the host was asleep and the last successful distill is newer than two configured intervals, skip catch-up
- otherwise run one catch-up distill tagged with `source=catchup`
- never run one catch-up per missed interval

Planned CLI shape:

```bash
CODORQ_DISTILL_COMMAND="codex distill --workspace <workspaceId>" \
  codorq distill-run --scope workspace --workspace <workspaceId> --force
codorq distill-status --scope workspace --workspace <workspaceId>
```

For manual demo/debug runs, the operator can make the run visible without enabling scheduled distillation:

```bash
CODORQ_DISTILL_COMMAND="codex distill --workspace <workspaceId>" \
  codorq distill-run --visible --scope workspace --workspace <workspaceId> --force
codorq distill-status --scope workspace --workspace <workspaceId>
```

`--visible` is planned as explicit and manual. It does not schedule distillation, does not fan out across workspaces, and does not change the planned staged-result review model. The command would run inside a tmux session named `codorq-distill-<workspace>-<scope>` with a pane title like `distill:<workspace>:<scope>:<family>`. The same lock and log paths remain authoritative, and `distill-status` would show the active lock metadata plus recent log lines while the visible pane is only an operator observability surface.

The future CLI should load the distillation config, select the configured agent family or command, and start the corresponding agent/session with a bounded prompt. The agent should write a staged distill result back to Codorq, not directly mutate accepted memory. This keeps scheduling simple and lets each installation choose whether the nightly distill is performed by Claude, Codex, Antigravity, OpenCode, or a local model-backed command.

Planned in-flight distill sessions should write inspectable logs under `~/.codorq/logs/distill/`. The planned `distill-status` command would show the current lock owner, start time, latest log lines, staged result id if available, and last successful run.

## Near-Term Implementation Plan

1. Consolidate capture into one runner with trigger-specific wrappers for Claude, Codex, Antigravity, OpenCode, and manual commands.
2. Keep `session-channel-presence.mjs` focused on presence cleanup, with checkpoint fallback only for direct legacy usage.
3. Add shutdown-safe capture failure logs under `~/.codorq/logs/capture/`.
4. Extend capture output from a single last-activity digest into structured memory candidates.
5. Implement the candidate status model, decision fields, supersede links, and applied-memory derivation.
6. Implement the scope contract and conflict rules for global, family, workspace, and task memory.
7. Add `distill-run` CLI command that creates a staged distill result without applying it.
8. Add lock, missed-run, catch-up, and `distill-status` support.
9. Add distill provenance and semantic drift controls before allowing distill-derived memory promotion.
10. Add `distill-review` UI or CLI surface to accept, reject, edit, or apply distill proposals.
11. Add semantic indexing queue for accepted distill outputs.

## Open Design Questions

- Should candidates live in a typed DB table, markdown files, or both?
- Should transcript extraction be family-specific, or normalized through existing ingest adapters first?
- Should distillations run per workspace by default, with a separate weekly global distill?
- How should contradictory candidates be shown in the operator UI?
- Which model or local agent should perform distill synthesis when multiple agent families are available?
- Should low-confidence distill outputs require explicit human approval while high-confidence continuity updates can be lead-approved?
