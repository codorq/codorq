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

- **Stable Identity:** Agents should provide a `sessionId` during `agent_register` to reclaim their identity across restarts or transport reconnections.
- **Session Binding:** A `Runtime Session` is explicitly bound to an `Agent Instance` via `session_start`. This allows the runtime to know which terminal or harness is currently "occupying" an agent identity.
- **Liveness:** An agent is considered **Live** if it has a fresh heartbeat in an active session OR if its registration was touched very recently. The default heartbeat TTL is 10 minutes and can be overridden with `CODORQ_AGENT_HEARTBEAT_TTL_MS`.

## 2. Autonomous Startup Contract

Every Codorq-capable agent, when starting in a repository, MUST follow this sequence to establish context and identity:

### Step 1: Workspace Discovery
**Tool:** `workspace_resolve_by_path`
**Action:** Resolve the current working directory to a `workspaceId`.
**Fallback:** If no workspace is resolved, the agent may operate in "Repo Mode" (using repo-scoped task lists) or ask the operator to create a workspace.

### Step 2: Agent Registration
**Tool:** `agent_register`
**Input:** `workspaceId`, `family`, `roles`, `sessionId` (reclaimed from env or prior state).
**Effect:** Establishes the agent's role and identity in the workspace roster. Reclaims previous tasks via "Warm-start" logic if applicable.

### Step 3: Session Binding
**Tool:** `session_start`
**Input:** `agentId`, `workspaceId`, `sessionId`, `projectPath`, `title`.
**Effect:** Signals to the runtime and other agents that this terminal session is active and addressable.

### Step 4: Context Loading
**Tool:** `workspace_bootstrap`
**Action:** Load the full workspace context, including the current lead, active summary task, living brief, and actionable tasks.
**Shortcut:** Use `workspace_brief_get` for a compact narrative summary first.

### Step 5: Actionable Slice
**Tool:** `workspace_my_work`
**Action:** Identify the immediate "Next Step" based on assigned work and role-relevant ready tasks.

## 3. Execution Lifecycle & Occupancy

### Task Occupancy
- A task is **Occupied** when it is `assignedAgentId` matches a **Live** agent and its status is `in_progress`, `review_in_progress`, or `qa_in_progress`.
- A task is **Claimable** if it is `ready` and either:
  - Has no `assignedAgentId`.
  - Its `assignedAgentId` is NOT **Live** (stale registration and no active session).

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
If an MCP tool returns an `unknown_session_id` error, the agent MUST re-initialize transport and repeat the **Startup Contract** (Steps 2, 3, and 5) to recover its state.

### Lead Staleness
If the lead agent becomes stale, the runtime marks the lead state as `stale_locked`. Any active agent with the `lead` role may then `workspace_claim_lead` to resume orchestration.

### Register-Time Lead Election (Documented Exception)
The workspace lead lock normally changes only through `workspace_claim_lead` / `workspace_clear_lead`. `agent_register` is the single documented exception, restricted to two sanctioned cases (implemented in `decideRegisterLeadElection`, `src/core/lead-continuity.ts`, shared by the SQLite and Postgres register paths):

1. **Reclaimed existing lock** — a warm reclaim of the agent that already holds a `locked` lead state. This reflects existing state and cannot move the lock to a different agent.
2. **Explicit claim-if-missing** — the request explicitly lists the `lead` role AND sets `claimLeadIfMissing`, no other active lead exists, the workspace is not `stale_locked`, no foreign provisional lead is inside its 120s grace window, and the operator gate is not active. After the operator gate times out unanswered (5 minutes), the election is additionally restricted to capability tier >= 3 and recorded with the `operator-timeout-fallback` trigger; otherwise it records `implicit-register`.

Registration never grants lead implicitly: a warm reclaim without an explicit `lead` role in the request cannot resurrect a stale lead role or transfer the lock (enforced by explicit `lead` role + `claimLeadIfMissing` guards). Register-time elections always land as `provisional` (the operator can still override); only case 1 retains `locked`. Every election is written to `lead_transitions` and surfaced in the registration response's onboarding metadata as `leadElectionPath` / `leadElectionTrigger`.
