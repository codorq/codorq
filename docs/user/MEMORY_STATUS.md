# Codorq Memory Status

This page describes what Codorq 1.0 memory can be trusted for, what is opt-in, and what is not provided. Memory is one subsystem of the runtime; for active work, tasks, living briefs, review findings, QA results and checkpoints remain the source of truth.

## What Works Today

Codorq memory is durable collaboration memory:

- Agents write durable lessons, preferences and status notes with MCP tools such as `save_lesson`, `memory_upsert`, `memory_flush` and `memory_post_status`.
- Agents and operators search memory with `search_memory`. Full-text search works without extra services.
- Workspace continuity works through tasks, living summary briefs, review findings, QA results, channel history and checkpoints. For active work, these structured records are more important than free-form memory notes.
- Session and pre-compact hooks capture continuity notes when the agent family is configured with the Codorq hooks. Without hooks, agents write memory explicitly through MCP.
- New collaboration memory uses the four canonical scopes: `global`, `family`, `workspace` and `task`. The runtime also accepts six compatibility scopes from earlier surfaces: `repo`, `preferences`, `insights`, `lessons`, `session` and `collaboration`. The `user` input alias is accepted as `preferences`.

Practical guidance:

- Use memory for stable decisions, operator preferences, repeated lessons and handoff context.
- Use tasks, review findings, QA results and living briefs for executable work state.
- Use `save_lesson` only for reusable lessons, durable decisions, recurring failure modes or source-linked insights. Per-run callsign, pane and routing notes belong in `memory_post_status`, `channel_post`, `capture_checkpoint` or task metadata.
- Do not store secrets, credentials, private tokens or sensitive customer data in memory.

## Try a decision across sessions

Use a disposable workspace and two agent sessions connected to the same project. They can use different clients.

1. Ask the first agent to save the following decision for this project using `memory_upsert` with the key `shipment-dates` and the project path. “A shipment due on the report date is still on time. Compare calendar dates.”
2. In a fresh session in the same workspace, ask a second agent to use `search_memory` with the same project path to find the shipment date rule. Ask whether a pending shipment due on 15 December is late on a 15 December report.
3. Check that the agent cites the saved decision and answers “no”. If the search misses it, verify the workspace, scope and saved text before relying on the answer.

The decision tells both agents how to interpret a date. The task record tells them which change is ready for review, and the QA result records which commit passed.

## Memory Is Not The Context Window

Codorq memory and an agent's context window are different things, and Codorq treats them separately.

- **Stored memory and work records** live in PostgreSQL. They stay available when a session ends, is compacted, or is cleared.
- **The context window** belongs to the agent CLI. Codorq does not manage its contents. For bound terminal agents it measures usage where the client reports it, and it can request or run the client's own compact or clear command as described below.

How the two meet:

1. **Checkpoint.** An agent writes its own checkpoint with `capture_checkpoint`. A checkpoint is a stored record; writing one does not compact or clear anything.
2. **Compact or clear.** By default (`advisory` mode) Codorq asks the agent to checkpoint when its measured context usage crosses the workspace threshold, and the compact or clear itself is left to the operator. A workspace can switch a family to `automatic`: the runtime then runs the command after the agent has acknowledged the exact request with a written checkpoint. Automatic commands are available for Claude Code (`/compact` and `/clear`) and Codex (`/compact`). Antigravity and OpenCode commands are not driven. A busy pane or text the operator is typing defers the command.
3. **Resume.** On its next verified check-in the agent receives its latest own checkpoint before its work queue, and continues from that checkpoint and the task record. A delivered request or a written checkpoint does not prove that a reset happened.

Thresholds, modes, per-family settings and the exact conditions are in the [context lifecycle policy](CONFIGURATION.md#context-lifecycle-policy-workspacemetadatacontextpolicy).

## What Is Opt-In

These capabilities are off by default and need explicit configuration and validation:

- **Semantic search.** `search_memory` adds vector similarity when `CODORQ_SEMANTIC_ENABLED=true` and a real embedding provider is configured. Older memory benefits only after an explicit backfill.
- **Manual reviewed distillation (`memory_loop`).** An agent selects explicit, source-linked captures, prepares an immutable input snapshot, generates proposals with a model it runs itself, and submits them as candidates. A distinct reviewer or lead accepts or rejects each candidate; only accepted candidates are published and indexed, and a fresh agent on another task can then retrieve the item and record that it used it. Nothing is scheduled. The full action contract is in [Manual memory loop](../memory/MEMORY_LOOP.md).
- **CLI distillation (`distill-run`).** A separate manual command that refuses to start unless `CODORQ_DISTILL_ENABLED=true` or `--force` is passed. It is not connected to `memory_loop`. See [Memory Distillation](CONFIGURATION.md#memory-distillation-manual-opt-in).

Curated memory and hard-budget bootstrap memory remain lead- or operator-mediated. Search results can include stale or low-value notes; prefer recent structured task state and accepted lessons over broad transcript-style memory.

## What Is Not Provided

- Automatic or scheduled distillation. `CODORQ_DISTILL_SCHEDULE` is not read by any runtime component.
- Automatic contradiction detection or resolution. `memory_loop` refuses a second accepted item under the same key unless the reviewer accepts an explicit supersession; it does not judge whether two differently keyed items contradict each other.
- Automatic secret classification beyond the configured redaction safeguards.
- Perfect recall from terminal transcripts or every model conversation.
- Replacement of agent-local memory files. Codorq memory is shared runtime memory; family-specific local memory may still exist separately.
- Measured retrieval-quality or productivity benefits. No such figures are claimed for 1.0.

## Opt-in recipe for local Ollama and PostgreSQL

This recipe uses two distinct local models, one per role:

| Role | Model | Notes |
|------|-------|-------|
| Embedding | `embeddinggemma:300m` | 768 native dimensions |
| Generation (distillation proposals) | `qwen2.5:0.5b` | Run by the caller; Codorq never calls a generation model |

Prerequisites: a running Ollama at `http://127.0.0.1:11434` and the Codorq PostgreSQL database. The lexical loop and stored-vector semantic search below work without pgvector. Pull the models explicitly; Codorq never pulls models or retries on your behalf:

```bash
ollama pull embeddinggemma:300m
ollama pull qwen2.5:0.5b
```

### 1. Semantic search for `search_memory`

```bash
export CODORQ_SEMANTIC_ENABLED=true
export CODORQ_SEMANTIC_PROVIDER=ollama
export CODORQ_SEMANTIC_MODEL=embeddinggemma:300m
export CODORQ_SEMANTIC_DIMS=768
node dist/index.js memory-backfill-embeddings --dry-run   # count documents, write nothing
node dist/index.js memory-backfill-embeddings             # embed existing memory_docs in batches
```

Restart the runtime with the same environment so new searches embed the query. The default Ollama endpoint is `http://127.0.0.1:11434/api/embeddings`; override it with `CODORQ_SEMANTIC_ENDPOINT`.

Behaviour to expect:

- Set `CODORQ_SEMANTIC_DIMS` to the model's native size. A different value does not fail: vectors are truncated or zero-padded to the configured size, which degrades ranking.
- Similarity is computed by the runtime over stored vectors; this path does not require the pgvector extension.
- If the provider is unreachable or the model is missing, the query embedding is skipped with a `semantic query embedding skipped` warning and `search_memory` returns full-text results only. Backfill counts per-document embedding failures in its `failed` total.
- Startup markdown sync does not generate vectors. Run the backfill again (or `memory-rebuild-index --semantic`) after adding many documents.

### 2. Manual reviewed distillation with `memory_loop`

Follow the numbered steps in [Manual memory loop](../memory/MEMORY_LOOP.md). In short, on an owned task:

1. Capture with `memory_candidate_create` (`source:"operator"`, `scope:"workspace"`, a one-line summary and the source link in `evidenceRefs`).
2. `memory_loop` `prepare` with the capture IDs and the generation model label (`provider:"ollama"`, `model:"qwen2.5:0.5b"`). Preparing the same unchanged inputs again returns `noop:true`.
3. Generate proposals yourself, for example with Ollama `/api/chat` using the prompt and JSON schema exported by `src/core/memory-loop-generation.ts`, then `submit` them. Resubmitting the identical output is a no-op. If generation fails, call `fail`; a failed run cannot be submitted.
4. A distinct reviewer or lead calls `review` with `accept` or `reject`.
5. `apply` publishes the accepted item and indexes it.
6. A fresh agent on another task calls `retrieve`, then `use` with optional `helpful` or `unhelpful` feedback.

Through MCP, `retrieve` supports `retrievalMode:"lexical"`. Vector and hybrid loop retrieval are a programmatic opt-in (`ServiceOptions.memoryLoopVector`) that requires the pgvector extension and is not exposed as an environment switch in 1.0. From a source clone (the release archive does not include `scripts/`), two scripts exercise them against an isolated database and must never point at the runtime database (they refuse the runtime host and port and require the `codorq_memory_loop_` prefix):

```bash
CODORQ_TEST_PG_PORT=<isolated port> CODORQ_TEST_PG_DB=codorq_memory_loop_<name> CODORQ_TEST_PG_PASSWORD=<password> \
  node --import tsx scripts/run-memory-loop-real.ts <evidence-dir>/happy
CODORQ_TEST_PG_PORT=<isolated port> CODORQ_TEST_PG_DB=codorq_memory_loop_<name> CODORQ_TEST_PG_PASSWORD=<password> \
  node --import tsx scripts/run-memory-loop-real-failures.ts <evidence-dir>/failures
```

Both scripts drop and recreate the `public` schema of the database they are given.

Failure behaviour of the loop is strict and leaves accepted memory unchanged:

| Condition | Result |
|-----------|--------|
| Embedding model missing | `apply` and vector retrieval refuse with `MEMORY_LOOP_EMBED_HTTP_404` |
| Ollama unreachable | `apply` and vector/hybrid retrieval refuse with the connection error |
| Embedding dimension changed | `MEMORY_LOOP_VECTOR_DIMENSION_OR_VALUE` (provider returns a different size) or `MEMORY_LOOP_VECTOR_CONFIG_REQUIRED` (configured and native sizes differ); stored vectors of another size refuse as `MEMORY_LOOP_STORED_VECTOR_STALE_OR_DIMENSION` |
| Same key as an accepted item, no supersession | `review` accept refuses with `MEMORY_LOOP_EXPLICIT_CONFLICT_REVIEW_REQUIRED` |
| Generation failed | the run is marked failed with `fail`; `submit` refuses with `MEMORY_LOOP_FAILED_RUN_REQUIRES_NEW_INPUT_OR_PLAN` |

The embedding is computed before any file or index is published, so a provider failure publishes nothing. There is no fallback from vector or hybrid to lexical retrieval, and no truncation or padding of loop vectors.
