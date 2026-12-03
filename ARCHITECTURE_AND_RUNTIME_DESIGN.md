# Codorq Architecture and Runtime Design

Codorq coordinates a developer and multiple coding agents on one host. It keeps
task ownership, review findings, QA evidence, approvals, and shared memory in a
workspace so that work can resume across agent turns and sessions.

Use [Getting Started](docs/user/GETTING_STARTED.md) to install and run Codorq.
The [Architecture Entry Point](docs/architecture/ARCHITECTURE.md) indexes the
focused subsystem and operator guides.

## System layers

| Layer | Responsibility |
| --- | --- |
| Runtime and CLI | `src/index.ts` opens the shared service and exposes setup, recovery, and administration commands. `codorq up` starts the MCP HTTP service, Cockpit, and channel server. |
| Agent interface | `src/mcp/server.ts` serves MCP over stdio and streamable HTTP. Tool profiles filter discovery. The handlers still check identity, role, workspace, and action authority. |
| Coordination | `src/core/` contains the service and its workspace, task, workflow, agent, scheduling, and delivery domains. MCP, the web API, and the CLI use this backend for durable state changes. |
| Operator interface | `src/web/server.ts` serves the local API and the Cockpit frontend from `web/`. Cockpit exposes workspace state, release and task queues, findings, QA, approvals, and runtime controls. |
| Execution | `src/execution/` provides session management, terminal launchers, and supervised execution plans. The scheduler matches eligible work to compatible agents. Terminal input and wake delivery require a verified binding and suitable target state. |
| Storage and memory | `src/db/` owns adapters, schema, and migrations. `src/memory/` manages scoped memory, files, and capture infrastructure. |
| Channels and hooks | `src/channel/socket.ts` handles live messages and presence. Supported client hooks report lifecycle events and can help recover a session binding. Use the [Terminal Control Plane](docs/architecture/TERMINAL_CONTROL_PLANE.md) for current capabilities and limits. |

Task ownership, workflow gates, review and QA results, and operator decisions
are read from their durable records. Memory supplies reusable context. Channels
carry attention and presence, and channel history can preserve a conversation.
A wake or channel message can prompt a check-in. The receiving agent still
needs a verified identity and a valid task claim to change task state.

## Storage and primary records

The shared runtime requires PostgreSQL. SQLite is available for isolated
automated tests and as the source of the explicit SQLite-to-PostgreSQL import.
The [Storage Boundary](docs/architecture/STORAGE_BOUNDARY.md) explains adapter
ownership. See [Backup and Restore](docs/user/BACKUP_AND_RESTORE.md) before
migrating or upgrading an existing data directory.

The PostgreSQL schema and migrations in `src/db/` include the following records.
This table groups the main tables by responsibility.

| Records | Purpose |
| --- | --- |
| `workspaces`, `workspace_paths`, `agent_instances` | Collaboration scope, project-path mappings, and agent identities and roles. |
| `sessions`, `messages`, `lessons` | Session history and reusable lessons recorded by agents. |
| `memory_docs`, `memory_doc_vectors` | Scoped memory and optional semantic embeddings. PostgreSQL keyword search uses a text-search vector and GIN index. |
| `task_lists`, `releases`, `tasks`, `task_dependencies`, `task_events` | Work items, release membership, dependencies, and task history. |
| `summary_task_workflows`, `summary_task_roster_slots` | Summary workflow type, phase, plan state, execution gate, living brief, and expected roles. |
| `review_findings`, `qa_results`, `approvals` | Review findings, independent validation records, and recorded decisions. |
| `execution_plans`, `execution_agents`, `execution_runs`, `execution_logs` | Optional plans, executor slots, run history, and logs. |

Memory retrieval applies scope, sensitivity, and search policy. Keyword search
is available through PostgreSQL full-text indexing. Semantic retrieval is
optional and off by default. The task scheduler uses task and eligibility
records independently of semantic retrieval. See the
[Memory System Guide](docs/memory/MEMORY_SYSTEM_GUIDE.md) for capture and reuse.

## Task lifecycle

The following sequence shows the normal Git delivery path from `src/tasks/status.ts`.

```text
draft → ready → in_progress → ready_for_review → review_in_progress
      → ready_for_qa → qa_in_progress → tested → done
```

`blocked` parks work whose dependencies or execution conditions are unresolved.
`changes_required` sends a review correction back to implementation, and
`qa_failed` records failed QA. A correction that changes the candidate goes
through review again. The delivery guards also allow a later independent QA
result on an unchanged reviewed candidate in specific recovery cases.
`cancelled` and `done` are terminal.

An executable leaf needs acceptance criteria, a test plan, and a role or owner.
The runtime checks dependency completion, workflow readiness, release scope
and holds, and actor eligibility. An implementer hands off a candidate for
independent review, and QA records its result against the reviewed candidate.
For Git deliveries, `tested` records candidate acceptance. Final delivery
requires separate integration and completion evidence. Explicit non-Git work
can close through its own result and completion policy. See
[Multi-Agent Plan Execution](docs/agents/MULTI_AGENT_PLAN_EXECUTION.md) for
claiming, handoff, review, QA, and delivery rules.

## Summary workflows

A summary task coordinates child work in a `delivery`, `review`, or `analysis`
workflow. The state model in `src/shared-workflow-state.ts` supports the
`planning`, `execution`, `review`, and `analysis` phases. Which phases are used
depends on the workflow. The workflow tracks `executionReady` separately from
the status of any child.

For planned delivery, the lead records the plan, obtains the applicable
approvals, releases eligible execution, and keeps the role queues supplied.
Child tasks inherit their summary workflow and still pass their own
implementation, review, QA, and delivery checks. The lead integrates accepted
work through the delivery lane and reconciles blocked or incomplete handoffs.

## Agent startup and briefs

An agent checks in with `workspace_my_work` after it has recovered or established
its own session identity. The response includes its active and assigned work,
eligible work for its roles, and available continuation or channel attention.
The agent reads the task and applicable evidence before claiming work. An idle
agent can remain available for presence and future assignments.

Workspace, role, and agent briefs are generated from current records and provide
different views of the same workspace. Workspace briefs summarize status and
attention, role briefs focus on a lane, and agent briefs focus on the current
agent's work. Use the [Execution Model](docs/architecture/EXECUTION_MODEL.md)
and [Tools Reference](docs/user/TOOLS_REFERENCE.md) for the full check-in and
recovery workflow.

## Configuration and operator boundaries

[Configuration](docs/user/CONFIGURATION.md) lists the current environment
variables and defaults. Key settings include `CODORQ_DIR` for the runtime data
directory, `CODORQ_NAMESPACE` for default scope, and `CODORQ_DB_ENGINE` for
storage selection. `CODORQ_PG_URL` takes precedence over discrete
`CODORQ_PG_*` connection fields. `CODORQ_PROFILE`, `CODORQ_POLICY`,
`CODORQ_SENSITIVITY`, and `CODORQ_RETENTION_POLICY` govern memory behavior.

The operator uses [Cockpit](docs/user/USER_MANUAL.md) to manage workspace and
release controls, inspect current work, review evidence, and make approval
decisions. Holds can stop new dispatch while active tasks drain. A recorded
approval still needs an authorized actor to carry out the approved action.

Codorq's core MCP and database functions can run without terminal automation.
A client with a supported terminal binding can additionally receive routine
wakes and participate in context lifecycle recovery under runtime and operator
policy. See the [Compatibility and Support Contract](docs/user/PUBLIC_PRODUCT_CONTRACT.md)
for the platform and client scope.
