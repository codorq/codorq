# Memory Scope Contract

This document defines the concrete scope, storage, read order, conflict rules, and retention
semantics for Codorq memory. It is the authoritative reference for memory distillation and capture
implementations.

## Scopes

Memory is partitioned into four canonical collaboration scopes, from broadest to narrowest:

| Scope | Description | Addressable by |
|-------|-------------|----------------|
| `global` | Rules and lessons that apply across all workspaces and agent families | All agents, all workspaces |
| `family` | Behavioral tuning and lessons specific to one agent family | Targeted to one agent family (family-specific tuning; access isolation across families is not security-enforced by the shared local DB) |
| `workspace` | Workspace-local context, decisions, and continuity | Agents in that workspace |
| `task` | Task-level continuity, handover notes, and fine-grained progress | Agents on that task |

> **Access Control Note**: Scope markers organize memory recall, precedence, and targeting across sessions. Codorq operates as a local collaboration runtime; scope filtering does not construct process-isolated multi-tenant security fences. All active agent instances in a local workspace query a shared storage engine.

The MCP input enum and `memory_docs.scope` column also accept compatibility scopes from earlier
memory surfaces: `repo`, `preferences`, `insights`, `lessons`, `session`, and `collaboration`.
New runtime capture should prefer the four canonical scopes. Compatibility scopes remain readable
and searchable until a reviewed migration maps or archives the legacy rows.

For operator-facing MCP input, `user` is accepted as a friendly alias for `preferences`. It is
normalized before validation and is not stored as a distinct `memory_docs.scope` value.

Compatibility mapping:

| Compatibility scope | Canonical meaning | Default memory type |
|---------------------|-------------------|---------------------|
| `repo` | workspace/project memory, usually with `projectPath` | `note` |
| `preferences` | stable keyed preferences | `preference` |
| `insights` | observations and analysis | `insight` |
| `lessons` | reusable lessons | `lesson` |
| `session` | task/session continuity | `session` |
| `collaboration` | workflow status and coordination | `status` |

## Storage Model

```
~/.codorq/memory/
  global/                          # scope=global entries
  family/
    claude/                        # scope=family, family=claude
    antigravity/                   # scope=family, family=antigravity
    codex/                         # scope=family, family=codex
    opencode/                      # scope=family, family=opencode
  workspace/                       # scope=workspace, base64url(projectPath).md
  task/                            # scope=task, YYYY-MM-DD.md append logs
  repo/                            # compatibility scope=repo, base64url(projectPath).md
  preferences/                     # compatibility scope=preferences, base64url(projectPath).md
  insights/                        # compatibility scope=insights, base64url(projectPath).md
  lessons/                         # compatibility scope=lessons, base64url(projectPath).md
  session/                         # compatibility scope=session, base64url(projectPath).md
  collaboration/                   # compatibility scope=collaboration, base64url(projectPath).md
```

Canonical markdown memory lives under `~/.codorq/memory/` and is mirrored/indexed in
`memory_docs` for full-text and semantic search. The database remains the searchable source for
operators and agents; markdown is the append/capture surface for many tools.

Legacy installations may still have flat files such as `global.md`, `preferences.md`,
`insights.md`, `lessons.md`, `collaboration.md`, plus old `repo/` and `session/` directories. Readers
continue to ingest those files as compatibility surfaces. They are deprecated as write targets but
must not be deleted or rewritten without explicit operator approval. New writes for compatibility
scopes with a `projectPath` use the matching project-key file above so `memory_docs.project_path`
is preserved during indexing. Compatibility writes without `projectPath` remain cross-workspace only
when intentionally written through the global append stream.

Every memory entry (global, family, workspace, or task) MUST carry:

- `id` — unique identifier
- `scope` — canonical `global | family | workspace | task`, or a compatibility scope while legacy rows remain
- `workspaceId` — the workspace that originated this entry (required; set to a sentinel value
  such as `global` for scope=global entries that predate a workspace)
- `taskId` — the task that originated this entry (nullable)
- `agentFamily` — the family that wrote this entry
- `agentId` — the specific agent instance that wrote this entry
- `sourceSessionId` — the session that captured the raw material (nullable)
- `distillRunId` — the distill run that proposed this entry (null if accepted directly without distillation)
- `createdAt`, `updatedAt`
- `memoryType` — typed category such as `note`, `preference`, `lesson`, `insight`, `status`,
  `session`, `task`, or a domain-specific reviewed type

Global and family entries additionally MUST carry:

- `sourceWorkspaceId` — the workspace that was active when the entry was promoted
- `sourceTaskId` — nullable; the task associated with the originating capture event

This provenance is required for retention after workspace deletion (see below).

Daily task memory has one additional rule: reads are non-mutating. `daily.md` resolves to
`memory/task/<today>.md`, but setup and reads do not create empty task files. Writers create the
file only when appending non-empty content.

Curated bootstrap memory has a hard-budgeted index layer:

```
memory/
  curated/
    global.md
    workspace/
      <base64url(projectPath)>/
        index.md                 # injected by workspace_bootstrap
        topics/*.md              # optional on-demand detail documents
```

The injected index must fit within the configured character budget and must include utilization
metadata. If the file exceeds the budget because of manual edits or legacy import, bootstrap returns
only an over-budget diagnostic with a `memory_get` path; it does not silently truncate. Appending to
the curated index is disallowed when it would exceed the budget. Writers must replace, merge, or
consolidate entries. Promotion into this layer requires an accepted memory candidate on the
agent-callable path.

## Bootstrap Read Order

At session start, an agent MUST load memory in this order:

1. **global** — load all accepted global memory entries
2. **family** — load all accepted entries for the current agent family
3. **workspace** — load all accepted workspace-scoped entries for the active workspace
4. **task + briefs** — load task-scoped entries for the active task, plus the current living brief
   and summary-task brief

Later scopes override earlier scopes for facts and preferences within the execution scope. A
workspace preference for, say, code style overrides the global default while executing in that
workspace.

In the current implementation this read order is a resolution/override **model**, not the literal
shape of the bootstrap response. `workspace_bootstrap` returns workspace and task state plus compact
memory **digests** — user preferences, workflow rules, repo rules, and recent lessons — rather than
four separately partitioned `global`/`family`/`workspace`/`task` sections with per-tier override
metadata. Global and family memory may additionally be pre-loaded by the session-start hook before
the MCP bootstrap call, and compatibility scopes are folded into the same effective digests for
reads.

### Scope Override Semantics

- **Lower scope overrides higher scope for reads within that scope.** A `workspace`-scoped
  style preference wins over the `global` default while executing in that workspace. It does NOT
  affect other workspaces.
- **Higher-scope writes from distillation are planned to be strictly gated.** The current
  release-minimum path supports explicit memory-candidate review and curated-memory apply.
  The future distill flow must run global/family proposals through the conflict check before
  applying them (see below).

## Conflict Handling for Higher-Scope Writes

The current public candidate flow can stage and review memory proposals. The planned distill
conflict gate will create a conflict candidate whenever a distill proposes a global or family
memory write that contradicts an existing accepted entry at that scope.

### Definition of "Contradicts"

An entry `B` contradicts accepted entry `A` if:

- they share the same `key` or `topic` (for preference/policy entries), OR
- their `summary` embeddings are within the configured similarity threshold AND they assert
  different values, rules, or recommendations

Identical or complementary entries do not create conflicts and may be auto-applied subject to
the `CODORQ_DISTILL_REQUIRE_REVIEW` setting.

### Planned Conflict Candidate Fields

The release-minimum public candidate flow supports create/list/inspect/accept/reject and curated-memory apply. The future distill conflict gate will extend memory candidate records (see `MEMORY_DISTILLATION_PLAN.md` §2) with these additional fields:

| Field | Type | Description |
|-------|------|-------------|
| `conflictType` | `string` | planned `scope_escalation` — workspace distill proposing global/family write |
| `conflictingMemoryRef` | `string` | Id of the accepted entry that contradicts the proposal |
| `conflictingSummary` | `string` | Summary of the accepted entry for reviewer context |
| `requiredApprovalRole` | `string` | `lead` or `operator` (operator required when existing entry is `global`) |

### Planned Resolution Flow

1. Distill proposes global or family write.
2. Codorq checks accepted entries at that scope for contradiction.
3. Planned: if contradiction found, create conflict candidate with `status=candidate`, `conflictType=scope_escalation`.
4. Route to workspace lead for `scope=family` conflicts, or to operator for `scope=global` conflicts.
5. Reviewer approves or rejects:
   - **Approve**: apply the proposed write; update `conflictingMemoryRef` entry with `status=superseded`.
   - **Reject**: mark candidate `status=rejected`; existing accepted entry unchanged.
   - **Merge**: reviewer edits proposal; apply merged result; mark original `status=superseded`.
6. Decision recorded in `decidedBy`, `decidedAt`.

### Auto-Apply Conditions

For the planned distill conflict gate, a distill-proposed global or family write MAY be
auto-applied (without explicit lead/operator review) only when ALL of the following hold:

- No accepted entry at that scope contradicts it.
- `CODORQ_DISTILL_REQUIRE_REVIEW=false` (default is `true`).
- The candidate `confidence` exceeds `CODORQ_DISTILL_AUTO_APPLY_THRESHOLD` (default: 0.9).
- The candidate has at least one non-distill evidence ref.

If any condition fails in the planned gate, the write lands as a conflict candidate requiring review.

## Retention After Workspace Deletion

Global and family memory entries MUST survive workspace deletion.

When a workspace is deleted or archived:

1. Workspace-scoped memory entries are soft-deleted (marked `status=archived`) but retained in
   the database with their `workspaceId` intact.
2. Global and family entries that originated from that workspace retain their full provenance
   fields: `sourceWorkspaceId`, `sourceTaskId`, `sourceSessionId`, `agentId`, `evidenceRefs`.
3. These entries remain fully active and readable by all agents.
4. The `sourceWorkspaceId` provenance allows later audit: which workspace first surfaced a rule,
   which task generated the original evidence.

### Provenance Query

Operators should be able to ask: "Which memory entries came from workspace W?" The answer is all
entries (in any scope) where `sourceWorkspaceId = W`. This supports:

- post-deletion audit of rules that came from a now-deleted project
- conflict resolution when two workspaces produced contradictory global rules
- cleanup of stale entries after a project is retired

## Summary

| Concern | Rule |
|---------|------|
| Global storage path | `~/.codorq/memory/global/` |
| Family storage path | `~/.codorq/memory/family/<family>/` |
| Bootstrap order | global → family → workspace → task/briefs |
| Lower-scope override | workspace overrides global/family for reads within that workspace |
| Higher-scope write gating | planned distill gate routes contradictory global/family proposals to a conflict candidate requiring lead/operator approval |
| Global conflict approver | operator |
| Family conflict approver | lead (or operator) |
| Required provenance fields | `id`, `scope`, `workspaceId`, `taskId`, `agentFamily`, `agentId`, `sourceSessionId`, `distillRunId`, `sourceWorkspaceId` (global/family), `sourceTaskId` (global/family) |
| Required typing | new writes include `memoryType`; legacy rows can be inferred from `scope`/`type` until operator-approved backfill |
| Workspace deletion | workspace entries soft-deleted; global/family entries retained with `sourceWorkspaceId` |
