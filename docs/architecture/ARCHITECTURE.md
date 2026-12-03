# Codorq Architecture Entry Point

Use this map to find the focused guides for Codorq. The [Architecture and Runtime Design](../../ARCHITECTURE_AND_RUNTIME_DESIGN.md) describes how the system layers fit together.

## Current Runtime Model

Codorq is a workspace collaboration runtime with:

- PostgreSQL 16+ shared state for runtime use; SQLite is accepted only for automated tests and one-way import.
- MCP tools as the agent control plane.
- A local web UI for human operators.
- Terminal-backed Claude Code, Codex, Antigravity, and OpenCode sessions as the execution plane.
- Durable tasks, workflow gates, review findings, QA results, memory, channels, and generated briefs.

Source of truth order: tasks and workflow records first, memory for accepted facts and lessons, channels for transport and attention.

## Control-Plane Model

Codorq has one durable control plane and two transport surfaces:

- **MCP tools are the authoritative agent control plane.** Agents use MCP for task transitions, assignments, review findings, QA results, memory writes, workflow gates, channel posts, and check-ins. MCP validates state transitions, records audit events, updates the same backend used by the UI, and applies progressive-disclosure payload budgets.
- **The channel socket is a live attention and presence transport.** The socket/SSE path is for low-latency operator UI updates, hook notifications, presence, and terminal push. Channel messages are persisted and surfaced to agents through `workspace_my_work.channelAttention`, but raw socket traffic does not own task status, assignment, review, QA, workflow state, or memory.
- **The CLI is a thin compatibility and recovery wrapper.** Use it when MCP client tooling is unavailable after hydration/retry, for operator/admin recovery, or for local runtime development. It must call the same backend paths and must not become a second source of truth through raw DB writes or socket-only coordination.

Normal `c` check-ins should call `workspace_my_work`. Use full `workspace_bootstrap`, task graph detail, raw channel history, or CLI recovery only when a narrower MCP call cannot provide the needed context or the MCP tool surface is unavailable after retry.

## Current Guides

### Setup And Configuration

- [Getting Started](../user/GETTING_STARTED.md): install, `npm run up`, MCP client setup, skills, hooks, and first validation.
- [Configuration](../user/CONFIGURATION.md): environment variables, Postgres/SQLite selection, semantic search, hooks, channel paths, and runtime settings.
- [Tools Reference](../user/TOOLS_REFERENCE.md): MCP tool list and payload behavior.
- Compatibility and Support Contract (`docs/user/PUBLIC_PRODUCT_CONTRACT.md`): versioned compatibility, stable/experimental/planned APIs, and support boundaries.

### Operator UI

- [User Manual](../user/USER_MANUAL.md): how to use Cockpit, the workspace directory and Overview, tasks, review, QA, channels, memory, logs, and admin surfaces.

### Workflows And Agent Operation

- [Agent Guidelines](../agents/AGENT_GUIDELINES.md): common agent rules, task evidence, channels, heartbeat, and handoff discipline.
- [Family Guidelines](../agents/FAMILY_GUIDELINES.md): Claude Code, Codex, Antigravity, and OpenCode-specific behavior.
- [Role Guides](../agents/ROLE_GUIDES.md): lead, worker, reviewer, and QA role responsibilities.
- [Multi-Agent Plan Execution](../agents/MULTI_AGENT_PLAN_EXECUTION.md): delivery workflow from planning through review and QA.
- [Task Initiation Protocol](../agents/TASK_INITIATION_PROTOCOL.md): how substantial work should be created and prepared.
- [Planning Protocol](../agents/PLANNING_PROTOCOL.md): planning and approval expectations.
- [QA Strategy](../agents/QA_STRATEGY.md): validation and QA evidence guidance.

### Runtime Subsystems

- [Memory System Guide](../memory/MEMORY_SYSTEM_GUIDE.md): memory scopes, raw capture, accepted memory, and distillation.
- [Memory Scope Contract](../memory/MEMORY_SCOPE_CONTRACT.md): memory boundaries and scope behavior.
- [Memory Status](../user/MEMORY_STATUS.md): what memory does by default, what is opt-in, and what is not provided.
- [Terminal Control Plane](TERMINAL_CONTROL_PLANE.md): tmux-backed launch, pane binding, optional terminal-host focus, liveness, and recovery.
- [Execution Model](EXECUTION_MODEL.md): execution startup and autonomous session contract.
- [Operator Feed Contract](OPERATOR_FEED_CONTRACT.md): channel metadata contract for the Cockpit Operator Feed.
- [Storage Boundary](STORAGE_BOUNDARY.md): storage adapter boundary and engine split.
- [Progressive Disclosure Policy](PROGRESSIVE_DISCLOSURE_POLICY.md): MCP response budgets and file-ref envelopes.

## Historical Or Planning Documents

These documents remain useful for design rationale or migration context, but they are not the primary operator guide:

- Historical review audits and migration plans are retained in the private development repository.

## Documentation Maintenance

When changing architecture, workflows, tool surfaces, setup, or operator UI behavior:

- Update the focused guide that owns the topic.
- Update this map if a new current guide is added.
- Mark audit, roadmap, and recovery artifacts as historical when they are no longer current guidance.
- Record meaningful changes in [CHANGELOG.md](../../CHANGELOG.md).
