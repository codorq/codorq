# Codorq Execution Model & Autonomous Startup Contract

This document defines the formal execution model for Codorq and the contract for autonomous agent startup and session management.

## 1. Execution Model Terminology

| Entity | Description | Persistence |
| --- | --- | --- |
| **Workspace** | A logical boundary for a project or deliverable. Scoped by a unique `workspaceId`. | Durable (DB) |
| **Agent Instance** | A registered participant in a workspace (e.g., `agent-example-1`). | Durable (DB) |
| **Runtime Session** | A live terminal, harness, or browser connection. Tracked via `sessions` table and heartbeat. | Ephemeral/Stale-able |
| **Task** | A discrete unit of work with a status, priority, and metadata. | Durable (DB) |
| **Summary Task** | A parent context grouping related child tasks for a larger deliverable. | Durable (DB) |

### Agent Identity and Session Linkage

- **Stable identity:** An existing identity is recovered in its owning pane through the shipped family procedure. Its runtime session id identifies the session without granting binding authority.
- **Session Binding:** A `Runtime Session` is explicitly bound to an `Agent Instance` via `session_start`. This allows the runtime to know which terminal or harness is currently "occupying" an agent identity.
- **Liveness:** An agent is considered **Live** if it has a fresh heartbeat in an active session OR if its registration was touched very recently. The default heartbeat TTL is 10 minutes and can be overridden with `CODORQ_AGENT_HEARTBEAT_TTL_MS`.

## 2. Autonomous Startup Contract

Resolve the current workspace and follow the installed family skill and
[Getting Started](../user/GETTING_STARTED.md). Verify the existing identity in its own pane.
If its MCP transport is unbound, use the family continuity procedure and
[proof-based binding](../user/TOOLS_REFERENCE.md#identity_adopt). Reserve registration for a
genuinely fresh identity or the explicit `identity_continuity_unrecoverable` replacement path.
Once authenticated, use `workspace_my_work` for current assignments, inbox and role-ready work.

## 3. Execution Lifecycle & Occupancy

### Task Occupancy
- A task is **occupied** when an active stage is owned by a live agent.
- A `ready` task is claimable when it is eligible for the agent's role and is unassigned or
  assigned to that agent. An unavailable assignee's pin stays in place until the lead resolves it.

### The "c" Check-in Loop
The lightweight `c` check-in is the heartbeat of autonomous execution:
1. **Refresh:** Call `workspace_my_work`.
2. **Execute:** 
   - If `myInProgress` exists, resume.
   - Else if `assignedToMe` is `ready`, start highest priority.
   - Else if `readyForMyRoles` has a match, claim and start.
3. **Signal:** Post status updates to channels if significant progress is made.

## 4. Lead Orchestration Contract

The **Lead** agent has additional responsibilities:
- **Routing:** Unassign tasks from stale agents and reassign to live agents or roles.
- **Briefing:** Maintain the `livingBrief` for the active summary task.
- **Consistency:** Run `workspace_consistency_check` to identify and repair workflow drift.
- **Handover:** Use `capture_checkpoint` before exiting to ensure continuity.

## 5. Failure Modes & Recovery

### MCP Session Expiry
For `unknown_session_id`, re-initialize the transport and follow [MCP Session Recovery](../agents/AGENT_GUIDELINES.md#mcp-session-recovery) for the existing pane identity.

### Lead Staleness
If the runtime marks the lead lock `stale_locked`, verify the prior identity and refer the handover to the operator. A lead role alone does not grant authority to take over a stale lock.

### Register-Time Lead Election (Documented Exception)
The workspace lead lock normally changes only through `workspace_claim_lead` / `workspace_clear_lead`. `agent_register` is the single documented exception, restricted to two sanctioned cases (implemented in `decideRegisterLeadElection`, `src/core/lead-continuity.ts`, shared by the SQLite and Postgres register paths):

1. **Reclaimed existing lock** — a warm reclaim of the agent that already holds a `locked` lead state. This reflects existing state and cannot move the lock to a different agent.
2. **Explicit claim-if-missing** — the request explicitly lists the `lead` role AND sets `claimLeadIfMissing`, no other active lead exists, the workspace is not `stale_locked`, no foreign provisional lead is inside its 120s grace window, and the operator gate is not active. After the operator gate times out unanswered (5 minutes), the election is additionally restricted to capability tier >= 3 and recorded with the `operator-timeout-fallback` trigger; otherwise it records `implicit-register`.

Registration never grants lead implicitly: a warm reclaim without an explicit `lead` role in the request cannot resurrect a stale lead role or transfer the lock (enforced by explicit `lead` role + `claimLeadIfMissing` guards). Register-time elections always land as `provisional` (the operator can still override); only case 1 retains `locked`. Every election is written to `lead_transitions` and surfaced in the registration response's onboarding metadata as `leadElectionPath` / `leadElectionTrigger`.
