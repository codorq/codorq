# Codorq FAQ

This FAQ describes the **Codorq 1.0.2 source release**.

- [Getting started](#getting-started)
- [Agents and workflow](#agents-and-workflow)
- [Memory and context](#memory-and-context)
- [Data and deployment](#data-and-deployment)
- [Demo and roadmap](#demo-and-roadmap)

## Getting started

### What is Codorq?

Codorq is an Apache-2.0 runtime that automates the software development loop across the coding agents you already run. You set the goal and a lead agent can turn it into executable tasks. With automatic wakes enabled, Codorq checks which tasks are ready, routes them by role and availability, and wakes the agents that can act. Independent tasks can run in parallel.

When an implementation is ready for review, the runtime can wake an eligible reviewer. Passing review opens the QA stage, and failed checks return work for rework. The lead coordinates blockers and delivery, while the shared task graph and memory carry the decisions and evidence across handoffs. You step in for decisions or approvals that need you and review the result. [Architecture](../architecture/ARCHITECTURE.md) · [Automatic worker and lead wakes](USER_MANUAL.md#automatic-worker-and-lead-wakes) · [Task completion and delivery](TASK_COMPLETION_AND_DELIVERY.md)

### How do I try it?

Use Node.js 22, npm 10+, PostgreSQL 16+, and a supported agent CLI with access to a model. Use Git and tmux for the documented walkthrough. For a reproducible installation, install the 1.0.2 source from a fixed commit or its release archive rather than a moving branch, and follow the [Quick Start](QUICK_START.md) in that source. The previous [1.0.1 source snapshot](https://github.com/codorq/codorq/tree/f57463c298f3699d32f4509418f0ef9e4da89c0b) and its [source ZIP](https://github.com/codorq/codorq/archive/f57463c298f3699d32f4509418f0ef9e4da89c0b.zip) remain available but lack the 1.0.2 fixes.

For a small first trial, start one configured agent in a tmux pane at the project root and check in with `c`. Confirm the intended workspace and agent identity. Give it a small task and check that its work and handoff persist. The four-session walkthrough exercises separate lead, development, review, and QA identities.

### Can I work without opening Cockpit or using WezTerm?

Yes. The Cockpit and terminal can both be used for setup and normal work. To run Preflight from the built Codorq installation, use `node dist/index.js diagnostics` with the same PostgreSQL settings as the runtime and read **Health** in the generated report. Verify the agent's live binding separately with a check-in. WezTerm is optional. The documented pane-binding and wake features use tmux. Basic MCP operations depend on client configuration and the identity requirements of the action. [Quick Start](QUICK_START.md) · [Getting Started](GETTING_STARTED.md)

### What does it cost?

Codorq is free to use under Apache-2.0. Your costs depend on the agent clients, providers, hardware, and optional services you choose. We have no published end-to-end benchmark for additional tokens per task or cost savings.

## Agents and workflow

### Which agents can work together?

Codex, Claude Code, and Antigravity can use the same Codorq workspace through MCP. OpenCode is available as an experimental integration with its native TUI as the default. Each CLI retains its own model access and permission model. The Codorq skill explains the common workflow. Role skills describe the work each role does, while family guidance covers client-specific setup, hooks, and recovery. [Compatibility and evidence](PUBLIC_PRODUCT_CONTRACT.md#5-tested-client-and-platform-evidence) · [Bundled skills](../../templates/skills/)

### What does `c` do?

It is short for *check in*. A verified agent session calls `workspace_my_work` to see its active work, assignments, eligible tasks, and pending instructions. It can resume or take eligible work. The scheduler can prompt eligible idle agents to check in when wake automation is enabled and their panes are bound. The task stays recorded if a wake is delayed. [Check-in](TOOLS_REFERENCE.md#workspace_my_work) · [Worker and lead wakes](USER_MANUAL.md#automatic-worker-and-lead-wakes)

### Can I run Codorq alone? How many agents can I run?

One operator can use a solo agent or run several agents concurrently. Host resources and provider capacity set the practical limits. Available parallel work determines how many agents are useful. There is no published load benchmark or supported maximum agent count. Solo work can still use the task graph, searchable memory, and recorded handoffs. [Solo workflow](../agents/ROLE_GUIDES.md#solo-workflow) · [Product scope](PUBLIC_PRODUCT_CONTRACT.md#1-audience-and-scope)

### What do review, QA, and delivery prove?

The default workflow separates implementation, review, and QA identities. Policy can allow explicit, recorded exceptions. For Git work, review identifies the candidate and QA records what it checked. Successful QA makes the task `tested`. The required delivery record closes it as `done`. The Quick Start demonstrates delivery to a local branch. We have no comparative benchmark for code quality. [Task completion and delivery](TASK_COMPLETION_AND_DELIVERY.md)

## Memory and context

### What memory is shared?

Different agent clients can retrieve decisions, preferences, and lessons from the same Codorq workspace. Task records, findings, and QA results carry the evidence for active work. A check-in returns a work queue. For background, an agent can fetch a brief or search memory through MCP. A returning agent also receives its own saved checkpoint when available. The live context window and client-local notes stay with the agent client. [Memory Status](MEMORY_STATUS.md) · [Memory scopes](../memory/MEMORY_SCOPE_CONTRACT.md)

### How much context does it use?

Routine tool calls return short summaries. Agents can request more detail or open a referenced file when a supported result is too large to return inline. The shared skill loads once per session, with role and family guidance as needed. The default `legacy-full` MCP profile advertises 85 definitions. The experimental `core` profile advertises 26 and omits tools needed for the full first-run workflow. Definition counts and skill-file sizes measure different things from provider tokens. [MCP response budgets](../architecture/PROGRESSIVE_DISCLOSURE_POLICY.md) · [MCP tool profiles](QUICK_START.md)

### Does Codorq distill memory automatically?

In 1.0.2, the reviewed memory loop is manual. A separate reviewer or lead can accept a source-linked proposal through MCP, and an apply step publishes and indexes it. Ordinary keyed preferences can be updated directly. [Memory Status](MEMORY_STATUS.md) · [Manual memory loop](../memory/MEMORY_LOOP.md)

## Data and deployment

### Who can reach my data? What leaves the machine?

Codorq 1.0.2 is designed for one trusted operator with Cockpit and HTTP MCP on loopback. The HTTP surfaces lack network-user authentication for a shared service. Pane binding and role checks identify and constrain workflow actors. The memory scopes guide retrieval within the shared runtime. Local processes under the same account are inside the trust boundary.

Core coordination makes no generative model calls. Agent clients can send prompts and project context to their configured providers. Codorq sends runtime records to its configured PostgreSQL endpoint. Optional semantic search can send text to a configured embedding provider, and optional Slack notifications send notification payloads. [Deployment boundary](../../SECURITY.md#http-deployment-boundary) · [Configuration](CONFIGURATION.md)

### Why PostgreSQL? Can I back up or move my data?

Codorq uses PostgreSQL 16+ for concurrent workflow writes and transactional checks on transitions and roles. You can use a dedicated database on an existing supported server and grant the necessary migration permissions. SQLite is used for isolated tests and historical import. To move an installation, back up PostgreSQL and the Codorq data directory as a matched pair and verify the restore before switching. [Storage boundary](../architecture/STORAGE_BOUNDARY.md) · [Backup and Restore](BACKUP_AND_RESTORE.md)

### Can I try it on a VM or in Docker?

A private Linux VM can run the standard installation for one operator. Keep the services on the guest's loopback interface and use SSH port forwarding for Cockpit access. The 1.0.2 source release ships no ready-to-run Docker image or Compose package. [Quick Start](QUICK_START.md) · [HTTP deployment boundary](../../SECURITY.md#http-deployment-boundary)

## Demo and roadmap

### Where can I see agents working together?

The Shipments demo follows one brief for a late-shipment dashboard. A Codex lead coordinates two implementation branches. The recording shows the date logic in QA while work on the dashboard interface continues. You can watch the 90-second edit or the complete five-pane session at 3×. [Watch the demo](https://codorq.dev/demo/watch.html)

### What is on the roadmap?

Current areas of interest include easier shared-memory curation, clearer Cockpit views and task dependencies, more reliable agent recovery and wakes, and a smaller MCP tool surface qualified for the full workflow. Terminal-independent identity and authenticated server deployment are longer-term directions. The backlog informs priorities and release scope. [Public product contract](PUBLIC_PRODUCT_CONTRACT.md#planned-not-shipped-in-this-baseline-and-core-auth-rollback-guard) · [Changelog](../../CHANGELOG.md)
