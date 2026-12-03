## Progressive Disclosure Policy (historical design note, 2026-04-18 / 2026-05-12)

Status: historical design note and payload audit; see `src/mcp/response-budget.ts` for the implemented `RESPONSE_BUDGET` and `deliverLargePayload` wrapper.
Context: 2026-04-18 incident — `workspace_bootstrap` returned ~79,486 chars and exceeded the per-tool-result cap, blocking a fresh agent from joining a workspace.

### Current audit snapshot (2026-05-12)

Representative local measurements from `codorq-runtime` were taken through the CLI/service layer to capture the raw payload shape before MCP file-ref wrapping. Byte counts below are stdout bytes from the local command result and are directionally accurate for the current workspace state.

| Surface | Current size | Budget target | Status |
|---|---:|---:|---|
| `workspace_bootstrap` full | ~130.9 KB | 8-12 KB inline summary, otherwise file-ref | Too large |
| `workspace_bootstrap --lite` | ~48.5 KB | 8-12 KB inline summary, otherwise file-ref | Too large |
| `workspace_my_work` | ~9.7 KB | <= 10 KB | Acceptable today |
| `review_findings` | ~164.8 KB | <= 12 KB inline summary, otherwise file-ref | Too large |
| `qa_results --limit 100` | ~99.4 KB | <= 12 KB inline summary, otherwise file-ref | Too large |
| `task_graph --lite` | ~133.7 KB | <= 12 KB inline summary, otherwise file-ref | Too large |
| `task_graph --no-lite` | ~931.8 KB | file-ref by default unless narrowly scoped | Catastrophic inline size |

What this means:

- The raw service/CLI payloads are still oversized for routine agent work on every audited surface except `workspace_my_work`.
- MCP already protects some of this with `deliverLargePayload`, but not consistently enough across the tool surface.
- The biggest remaining risk is not just one bad tool. It is inconsistent wrapper discipline, where some endpoints emit compact/file-ref envelopes and others still return full inline bodies.

### Principles

1. Progressive disclosure: every MCP tool returns the smallest useful shape by default. Detail requires an explicit follow-up call with a narrow id or scope.
2. Hard size budget per response. Never silently truncate. Either fit the budget or emit a ref to a cached file.
3. Bootstrap-style tools return counts + tiny slices + ids, never full graphs or long briefs.
4. Heavy reads (full task graph, full brief content, long search results, review/QA histories) are paginated, id-addressed follow-ups, or file+ref only.

### Tool classification

Every MCP tool falls into one of three classes:

- LOOKUP: always tiny, always inline. Example: task_get, agent_brief_get with capped body, memory_get by id.
- SUMMARY: bounded inline shape + explicit follow-up tools for detail. Example: workspace_my_work, review_finding_list (titles+ids only), task_graph summary-by-status.
- HEAVY: always file+ref unless the caller narrows scope to a guaranteed-small slice. Example: workspace_bootstrap full, task_graph full, long brief bodies, search_memory full hits.

### Response envelope

Shared helper `src/mcp/response-budget.ts`:

- `RESPONSE_BUDGET` constant. Default ~20,000 chars. Env override: `CODORQ_MCP_RESPONSE_BUDGET`.
- `deliverLargePayload(summary, full, { toolName, cacheDir })`:
  - serializes `full`, measures bytes.
  - if size <= budget: returns `{ kind: 'inline', data: full }`.
  - if size > budget: writes `dataDir/payload-cache/<toolName>/<uuid>.json`, returns `{ kind: 'file-ref', summary, cachedPath, size, ttlSeconds }`. The canonical cache root is `payloadCacheDir(dataDir)`; the nested `dataDir/.codorq/payload-cache` is a legacy location that the sweeper still cleans but nothing writes to.
- cache sweeper: expires entries older than TTL (default 24h) on server startup and on tool invocation.

### Known-risky tools, first-pass audit

Source: `src/mcp/server.ts`.

- workspace_bootstrap (1309 / 2104) — PRIMARY OFFENDER. Today packs full task graph + all agents + full workspace brief + all role briefs + agent brief + consistency checks + all preferences + up to 50 blocked tasks + 50 open findings + 20 QA results inline. Target: drop full graph; return counts + ids + tiny assignedToMe and readyForMyRoles slices; briefs become one-line summaries with follow-up ids; everything else is a count with "call tool X to expand". Budget ~8-12 KB.
- workspace_my_work (1321 / 2117) — cap `assignedToMe`, `myInProgress`, `readyForMyRoles` slices; drop free-form fields; keep `channelAttention` capped.
- workspace_brief_get (1334 / 2139) — long brief text must file+ref or return excerpt + cachedPath.
- role_brief_get (1370 / 2164) / agent_brief_get (1408 / 2179) — cap body; file+ref when long.
- task_graph (1187 / 1931) — default to summary-by-status + pagination, full graph only via opt-in `includeTasks: true` with file+ref.
- search_memory (873 / 1546) — cap result count + snippet length; file+ref for full hits.
- review_finding_list — trim detail strings, file+ref when list is long.
- qa_result_list — same pattern.
- memory_consistency_check / workspace_consistency_check — cap items + severity summary.
- summary_task_brief_get — text-heavy, file+ref by default.

### Wrapper coverage audit (2026-05-12)

Current `deliverLargePayload` usage in `src/mcp/server.ts`:

- Wrapped: `agent_register`, `task_graph` (non-summary modes), `workspace_bootstrap`, `workspace_my_work`
- Not wrapped: `workspace_brief_get`, `role_brief_get`, `agent_brief_get`, `summary_task_brief_get`, `review_finding_list`, `qa_result_list`, `workspace_consistency_check`

Implications:

- `task_graph` is structurally on the right path because `mode=summary` is small and heavier modes already go through file-ref delivery.
- `workspace_bootstrap` and `workspace_my_work` are also structurally correct, but the underlying service payloads remain far too large, so callers outside MCP still pay the cost.
- `review_finding_list` and `qa_result_list` are the highest-priority unwrapped MCP gaps because current workspace data already pushes them near or above 100 KB.
- `workspace_brief_get`, `role_brief_get`, `agent_brief_get`, and `summary_task_brief_get` remain vulnerable to long narrative text, even if they are not always the largest payloads in the current snapshot.

### Concrete size budgets

These should be treated as hard defaults for routine agent calls:

- `workspace_my_work`: 10 KB max inline
- `workspace_bootstrap`: 12 KB max inline summary; full payload via file-ref
- `task_graph`:
  - `summary`: 8 KB max inline
  - `lite`: file-ref whenever graph + events exceed 12 KB
  - `full`: file-ref by default unless the caller explicitly narrows to a tiny list
- `review_finding_list`: 12 KB max inline summary; full details via file-ref or task-scoped drill-down
- `qa_result_list`: 12 KB max inline summary; full details via file-ref or task-scoped drill-down
- `workspace_brief_get`, `role_brief_get`, `agent_brief_get`, `summary_task_brief_get`: 8 KB max inline excerpt; long text via file-ref
- `workspace_consistency_check`: 10 KB max inline summary with counts by severity/status

Summary shape expectations:

- Default list responses should return counts, ids, titles, severity/status, and timestamps.
- Long free-text fields (`detail`, `notes`, `livingBrief`, preference bodies, large metadata blobs) should not be part of the default inline shape.
- Every heavy summary should point to a narrow follow-up path: by `taskId`, `agentId`, `summaryTaskId`, severity, status, or pagination cursor.

### Size regression tests

- Seed a synthetic "stress" workspace: hundreds of tasks, dozens of agents, many findings, QA results, long briefs.
- For every registered MCP tool: call it, JSON.stringify the result, assert length <= `RESPONSE_BUDGET` or the response is a well-formed file-ref envelope.
- Wire into `npm run test`.

### Migration sequencing

1. Ship shared helper + tests (Deliverable 1). No user-visible change.
2. Finish raw payload reduction for `workspace_bootstrap` even though MCP now wraps it; the service/CLI shape is still too large.
3. Wrap `review_finding_list` and `qa_result_list` with summary-first/file-ref delivery.
4. Wrap `workspace_brief_get`, `role_brief_get`, `agent_brief_get`, and `summary_task_brief_get`.
5. Keep `task_graph` summary mode as the default discovery path and tighten `lite`/`full` follow-up expectations.
6. Revisit `workspace_my_work` only if role-split or channel attention growth pushes it past 10 KB.
7. Finish with consistency-check tools and edge cases.

This order is based on current measured risk, not only on the original April incident.

### Documentation

- `docs/user/TOOLS_REFERENCE.md`: per-tool class, size budget, file+ref envelope contract, follow-up patterns.
- Skills: codorq-mcp, codorq-claude, codorq-lead, codorq-worker, codorq-reviewer, codorq-qa — agents must expect file+ref envelopes and know how to read `cachedPath`.
- `CLAUDE.md`: short "progressive disclosure rules" note once policy is frozen.

### Out of scope

- Read-path write side-effects.
- Web UI `/api/*` endpoints (not bound by MCP tool-result cap).

### Next actions

- Retry `task_create` for the umbrella initiative once Codorq write path stabilizes.
- Promote this doc to the canonical reference when the umbrella task exists.
