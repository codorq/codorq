# Codorq Role Guides

Managed fresh and resumed agent launches preserve the launcher process's explicit nonsecret `CODORQ_PG_SSL` setting without loading shell rc files. Configure the supported launcher/service environment or operator launch profile first; existing clients need an authorized same-conversation relaunch and normal identity check-in, not a new registration or only a tmux environment update. See [agent launch TLS settings](../user/CONFIGURATION.md#agent-launch-tls-settings).

<!-- unexpected-agent-loss -->
Lead fleet sweeps include unresolved unexpectedAgentLoss incidents even with no runnable tasks. Inspect the precise refusal and recovery outcome, retain an accountable owner and next review deadline, and obtain verified recovery or supported current-generation disposition before concluding no work. A notice read, ACK or submitted prompt is not resolution.

Scope intent is checked on every actual entry into ready, including blocked recovery; new tasks still start only as draft or ready. Delivery ownership follows current durable assignment or a lead-designated integration owner, never an inferred claim from historical authorship alone. On every ordinary lead turn (including substantive questions or status requests), `c`, and wake, the lead checks the live fleet, reads inbound first, replenishes a useful batch of distinct executable role-ready tasks from the approved active plan (counting multi-role capacity once, letting the runtime pick/wake by default with per-agent assignment only as an exception) while keeping independent approved work moving past separate CI, deployment or operator holds, verifies pickup or records the specific refusal (or owner, real blocker and verified next action) alongside the normal reply while preserving explicit stop/pause, checkpoint, SoD, release and operator gates without busywork or duplicate notices, and advances one accepted Git candidate on the existing serial integration lane. Review and QA remain independent of source authorship under existing SoD policy. Queue proposals, scope counts, accepted SHAs and next-gate explanations grant no claim, resource, push, CI, deployment or publication authority.

Leads maintain summary containers and their workflow gates; developers, reviewers and QA
agents execute scoped child leaves. An assignee on a summary is coordination ownership, not
authorization to claim it as worker work. For child creation and correction without losing task
history, see [Summary containers and executable children](MULTI_AGENT_PLAN_EXECUTION.md#summary-containers-and-executable-children).
## Manual capture-to-reuse memory loop

The opt-in `memory_loop` protocol separates capture, independent review, strict apply/index, scoped lexical/vector/hybrid retrieval and explicit task use; see [the action contract and unexecuted product-corpus recipe](../memory/MEMORY_LOOP.md) for role, configuration, failure and real-provider acceptance gates.


Diagnostic collection follows `ready` implementation work with a dev or specialist role, then independent review and QA. `requiredRoles: ['qa']` cannot turn `ready` into a QA stage. Verification of an existing candidate belongs on its reviewed `ready_for_qa` task; report an actionable stage refusal instead of repeatedly waking a QA-only agent into an empty implementation queue.

Independent review and QA remain the automatic default. A verified operator or the active workspace lead may deliberately authorize one named agent for the current queued stage and exact candidate, using `metadata.routing.sodException`. Routine assignment does not authorize a conflict. Agents execute a valid recorded exception without re-deciding that authorization; claims still enforce identity, role, capability, holds, state and evidence. The runtime labels the result as using an exception, not independent verification. See [the tool contract](../user/TOOLS_REFERENCE.md#explicit-task-stage-sod-exception).

For manual Codorq Codex panes, use `codex --no-daemon`, including the first (`codex --no-daemon resume <conversation-id>` on resume). The shared Codorq runtime is separate. Verify the actual tool-shell ancestry even with this flag: an explicit local launch or an existing-thread resume can still yield a detached executor. A hook-registered identity with `unbound_caller` needs serving in-pane proof/adopt, never a second registration. A helper pane miss is not a mint refusal; follow [the exact own-pane recovery procedure](../user/TOOLS_REFERENCE.md#codex-hook-registration-versus-mcp-binding), including scoped native escalation for denied ancestry.

Workspace evidence metrics distinguish an active status claim from observed execution. The UI shares the runtime freshness classifier and workspace evidence window (90 seconds by default); review and QA use the claim's current-stage transition, so an earlier-stage ping does not prove current work. No execution record is unobserved. Progress counts non-cancelled, non-summary executable leaves; `done` is recorded completion, `tested` awaits integration, and delivery-proven counts require a complete accepted-candidate-bound recorded receipt. Every snapshot shows its observation time. Historical statuses are never rewritten by metrics. Seven-day cycle and first-pass samples use status-transition event time and current scope membership, excluding missing lifecycle origins; context pressure is not consumption and token consumption, cost and utilization remain unavailable.

A genuine current-round QA PASS can move Git work to `tested` even when the historical implementer is paused or its family is disabled in the workspace. Completion preserves source, reviewer and QA attribution. An explicit eligible delivery assignee or assignment clear takes precedence; otherwise an eligible live integration owner or implementer receives delivery work. If neither is eligible, delivery remains unassigned for lead routing. Disabled families still receive no new claims or automated wakes.

Repeated sweeps route each blocking finding generation once. An eligible implementer keeps an active correction claim; an exact-commit correction handoff stays available for independent review. New or reopened blockers and candidate changes require fresh correction routing. Open blocking findings still prevent QA advancement and completion, and reviewer/QA separation of duties and workspace holds still apply.

Replacement identities inherit review/QA conflicts from explicit runtime recovery records, including multiple hops. Pane reuse, duplicate cleanup, labels and legacy JSON hints do not establish lineage. An authorized explicit rotate with a verified successor records continuity; ambiguous legacy records require operator verification before recording recovery. Finding verification remains independent during correction; implementers may append correction evidence without resolving findings. Result authors must be active; transport-dead authors first recover their transport. Keep original source actors in evidence. Missing, cross-workspace or cyclic lineage fails closed; rotation never grants lead authority.

Context lifecycle: A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred below the configurable waiting-task compact threshold (`waitingCompactPct`, default 80%, Claude 50%); at or above it, compact is requested even below `softPct`, subject to the other policy gates. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset.

This document defines how each operational role should behave inside Codorq.

Use it together with:
- [User Manual](../user/USER_MANUAL.md)
- [Agent Guidelines](AGENT_GUIDELINES.md)
- [Multi-Agent Plan Execution](MULTI_AGENT_PLAN_EXECUTION.md)


Automated worker wakes require currently executable owned or claimable work. The runtime rechecks the semantic task queue before terminal delivery; role broadcasts require owned work, and a completed handoff wakes its actor only for another executable task. Empty or human-waiting queues remain silent, with `no_executable_worker_work` recorded for a refused delivery. Heartbeats maintain liveness without starting a turn. Direct agent/operator instructions, lead coordination, and checkpoint recovery use separate delivery paths. An explicitly addressed direct-channel follow-up to an agent that owns an active task (`in_progress`, `review_in_progress`, `qa_in_progress`) can wake that same live idle owner without changing its claim, or wait while its pane is busy and be delivered once when it is idle; the wait is cancelled when the agent's session or binding changes, the task ends or moves to another owner, or the agent checks in. The wake never acknowledges the message: it stays in the check-in inbox until the recipient acknowledges the page it read. Watchdog recovery requires a currently owned active task that is not waiting for a human decision.

Lead attention posted while the lead is working remains pending for terminal delivery. Routine lead wakes use one durable slot per exact runtime session across MCP requests, channel attention, scheduler retries and restarts. Busy ticks coalesce the latest state instead of queuing prompts; unread tasks and completion milestones remain durable. A verified `workspace_my_work` check-in acknowledges a submitted routine wake. Newer genuine bound work in the same current lead session can instead mark an older pending or reserved slot `superseded`, rotating its delivery token while retaining the latest attention and normal cooldown. Supersession does not acknowledge unread message bodies; read the addressed channels at a safe boundary. Session heartbeats, scheduler keepalive, inbox hints, timeouts and arbitrary actor IDs cannot supersede a slot. Newer delivery generations and busy panes, partial input, operator drafts and native decisions remain protected. Routine delivery keeps the configured cooldown, normally at least 120 seconds. Unacknowledged lead completions and addressed notices remain eligible for a reminder after cooldown even when the work queue is unchanged. Explicit operator directives and context recovery retain their existing authority and safeguards. Recent bound non-lifecycle MCP calls and actual pane/turn activity defer injection; operator input and workspace pause still prevent delivery. The idle report exposes a bounded diagnostic of the exact current lead-session cadence slot; scope, session or read uncertainty is shown as unknown, and the snapshot is not evidence of terminal delivery, acknowledgement or crash-safe capture.

During long work, inspect `task_activity_ping.channelAttention.readRequired` at the next safe boundary and before another long tool group. Read and drain `workspace_my_work.inbox` and use `channel_read` for full instructions; `channelAttention` is only a sample. Checkpoint source preparation before following a genuinely higher-priority authorized instruction. Running admitted tests or process groups must honor their stop/completion/closure contract before switching. Priority grants no execution permission, identity replacement, busy-pane input, modal bypass or draft overwrite. The hint is bounded, read-only and may repeat: it neither marks messages read nor advances cursors or consumes wake slots. The ordinary heartbeat retains its existing activity semantics.

Before routine terminal delivery, pending-slot persistence precedes renewed recipient, claim, hold, process and composer checks. A proven refusal before any paste or key attempt returns only its own token to attention; an uncertain terminal write stays pending unless a verified recipient check-in acknowledges it or newer genuine current-session work supersedes its generation. After the final awaited hold read, routine delivery evaluates the caller claim together with the current pending token and state before synchronous native process/composer inspection and write. Protected approval delivery retains its caller-claim-before-hold ordering.

## Shared Rules For All Roles

On intentional exit, unregister the departing lifetime and hand outstanding work back through runtime recovery. Closed agents are not wake candidates. The lead handles reassignment separately from agent health; absent historical exit evidence must remain unknown. Resume through the existing verified identity protocol.

Recover the existing pane identity before registration, including manual Codex sessions with no inherited identity variables; use the [process-ancestry startup procedure](../user/TOOLS_REFERENCE.md#session_start). Changing roles updates that identity. Replacing a different live owner requires explicit retirement.
Codex notify startup passes the rollout's selected canonical Sol model and its own pane at first registration. Once live panes are listed, it validates every `TMUX_PANE` value against process ancestry, including an old id absent after renumbering, so a restored environment cannot bind the wrong pane; manual MCP startup still supplies proven pane evidence directly.

Model changes preserve roles and identity; see [Codex model observation](../user/CONFIGURATION.md#codex-model-observation).

For fresh Claude onboarding, pass the SessionStart hook's `identityProof` on the first `workspace_my_work`; the call binds the interactive transport before returning work. A reconnected client uses `identity_adopt`; if hook proof is missing, mint one inside the bound pane with its exact runtime session and resolved live pane, never literal `${TMUX_PANE}`. Public IDs cannot authorize a rebind. An unverified call is a failure with proof/takeover guidance, not a usable read-only check-in.

Transport loss does not require a replacement identity: an in-pane proof can restore a `transport_dead` binding only for its exact recorded session and stable pane. Replaced bindings and dead-binding pane moves remain refused. Follow [identity adoption](../user/TOOLS_REFERENCE.md#identity_adopt), then refresh `workspace_my_work` before claiming work or a vacant lead lock.

Every role should follow these rules:

- treat Codorq MCP as the source of truth; do not rely on terminal chat history or guessed SQL for state
- keep task status honest and up-to-date
- use structured findings and QA results instead of vague comments
- avoid chat-only coordination; every major decision or completion must be durable
- inspect workspace context before starting work
- respect the enforced task transition rules
- **Durable Discipline:** after completing a task, always persist the result through Codorq tools (task update, finding, QA result) BEFORE reporting completion in the terminal
- after completing a task, immediately refresh `workspace_my_work` and continue into the next assigned ready task if one exists; do not wait for human confirmation
- never use active statuses as reservations: `in_progress`, `review_in_progress`, and `qa_in_progress` require same-turn execution
- **Direct Assignment Is Execution Authorization:** when `assignedToMe` contains a task whose status matches your active role (`ready` for dev, `ready_for_review` for reviewer, `ready_for_qa` for QA), claim it and execute in the same turn without asking for confirmation. The only valid reasons to pause: task has `blocked` status, you lack the required role, SoD policy blocks you and no valid explicit task-stage exception authorizes you, an explicit operator gate is stated in AC/metadata, dependency/AC ambiguity would materially change scope, or the transition fails. Anything else — including "reporting the next sensible step" or "awaiting direction" — is not a valid pause.
- **No Guessed SQL:** do not attempt to run raw SQL against Codorq storage unless explicitly performing maintenance; use MCP tools for all routine actions
- **Low-Noise Reporting:** after Codorq MCP calls, summarize the outcome in operator-readable prose instead of echoing raw JSON/tool payloads. Lead with the full task title and keep the task id only in parentheses or a secondary field; do the same for agent references by leading with `displayName` / `operatorLabel` and keeping backend ids diagnostic-only. Include status, verdict, checks, blockers, or next action as relevant; omit timestamps, empty arrays, routing internals, and metadata dumps unless the operator asks for full detail.
- **Operator-Facing Naming (Display Names First):** when naming agents in any operator-facing text (status lines, channel posts, handoffs, review/QA summaries, lead routing notes), lead with `displayName` / `operatorLabel` / callsign — e.g. `cl-example-gamma`, `cx-example-alpha`, `ag-example-beta`. Include the raw backend agent id only as a parenthetical diagnostic suffix when it actually helps (routing/session debugging, ambiguous identity recovery, MCP rebind notes). Backend ids still go into MCP call arguments, `actorAgentId`, `assignedAgentId`, durable metadata, and tool parameters. See `AGENT_GUIDELINES.md` § Operator-Facing Naming for the full rule and examples. Pair that with task-title-first references: `<task title> (<taskId>)`, not raw ids or backend-only shorthand.
- **Operator-Facing Output Contract:** treat `<displayName> [role]` and `<task title> (<taskId>) -> <status>` as the default reporting shape across dev, lead, reviewer, and QA updates. If a backend id is needed, append it after the display name in parentheses: `cl-example-1 (claude-example-1)`.
- **Coding Discipline:** implementation agents must read before writing, define observable success, keep diffs minimal, avoid speculative abstractions/dependencies, diagnose from real errors, and prove changes with tests/typecheck/build evidence. See `AGENT_GUIDELINES.md` § Coding Discipline For Implementation Work.

### Operating Modes

Agents (and humans) typically interact with a workspace in one of two modes:

- **Presence Mode (Default):** Maintain situational awareness, listen to channels, and load context. Presence never withholds claimable work: start immediately on `ready` work in `assignedToMe`, or on a claimable `ready` task in `readyForMyRoles`, which needs no direct assignment. Stay registered and terminal-bound while idle; do not unregister merely because no work is currently assigned.
- **Execution Mode:** Actively participate in the workflow by claiming tasks, moving them to `in_progress`, and driving them to completion.

See [Family-Specific Guidelines](FAMILY_GUIDELINES.md) for how these modes apply to different agent families.

The enforced task flow is:
- `draft -> ready | cancelled`
- `ready -> in_progress | blocked | cancelled`
- `in_progress -> blocked | ready_for_review | cancelled`
- `blocked -> ready | cancelled | tested` (`tested` only as the QA addendum of a candidate held straight from `qa_failed`)
- `ready_for_review -> review_in_progress | cancelled`
- `review_in_progress -> changes_required | ready_for_qa | cancelled`
- `changes_required -> in_progress | blocked | cancelled`
- `ready_for_qa -> qa_in_progress | cancelled`
- `qa_in_progress -> qa_failed | tested | done | cancelled` (`done` only under `completionPolicy: non_git`)
- `tested -> done | in_progress | cancelled` (`done` by the lead after serial integration)
- `qa_failed -> in_progress | blocked | cancelled | tested` (`tested` only as a same-candidate QA addendum)

`done` and `cancelled` are terminal states. `tested` is not: QA-passed Git work waits there for serial integration. The assigned developer prepares local integration; the lead can reroute an unavailable owner and verifies delivery. Remote push follows the workspace's configured authorizations. It is never a claim to pull from `readyForMyRoles`, and an explicit `releaseExecution: hold` stops new claims at every waiting stage.

### Solo Workflow

Codorq supports single-agent workspaces. Separation of Duties is the default for multi-agent execution, but a solo task can be explicitly declared with `metadata.workflowMode: "solo"`, `metadata.soloMode: true`, `metadata.routing.executionMode: "solo"`, or `metadata.routing.allowSodRelaxation: true` with a non-empty `metadata.routing.sodRelaxationReason` (or the equivalent `sodOverride` object). Unlike an authority-verified, candidate-scoped `metadata.routing.sodException`, these task-wide flags are recorded task declarations (not bound to a specific actor, stage, or commit, and not authority-verified on ordinary transports). When only one usable agent exists in a workspace and that agent has the needed roles, the runtime can also record the solo fallback automatically at the first review/QA stage; stale/ghost active rows do not force artificial reviewer/QA capacity.

When solo relaxation is active, the same agent may implement, review, QA, and complete the task. The task metadata records `routing.allowSodRelaxation=true` plus `routing.sodRelaxationReason`, so the audit trail explains why same-agent progression was allowed. Adding more agents later does not silently change that task's policy; new tasks use the current roster and default back to strict SoD unless solo mode is explicit or the workspace is again single-agent.

Terminal binding is not required for MCP task lifecycle. A plain terminal, Ghostty tab, or non-tmux WezTerm session can still register (`metadata.nonTerminal: true` / `terminalMode: "none"`) on its original connection, receive `workspace_my_work`, and progress tasks through MCP. However, missing terminal binding disables terminal prompt delivery, pane-title sync, and automated wake injection, and an existing no-tmux identity has no proof-based recovery (`identity-proof-mint` / `terminal-evidence`) after a transport reconnect — do not register a duplicate or promise session reclamation. When no terminal-control backend is available, use MCP/channel attention on the live connection rather than treating the agent as a ghost solely because tmux evidence is absent.

For OpenCode roles, the default is the native OpenCode TUI plus Codorq MCP: the operator starts the TUI, and once the identity is registered with its pane Codorq delivers automated wakes and pushes into the idle TUI; a headless identity without a pane binding is attention-only (use channel attention). Role ownership and task transitions always use the Codorq identity returned by MCP, never the OpenCode session id. The optional experimental linear adapter (`openCodeMode: "linear"`) preserves one OpenCode conversation, bounds each child turn, coalesces generic wake floods, prioritizes specific instructions, and marks the Codorq identity non-dispatchable while its transport is timed out or failed.

### QA-Fail Recovery

When QA fails a task, keep the review and QA gates intact.

Use this path for any file, code, or docs fix after QA failure:

```text
qa_failed -> in_progress -> ready_for_review -> review_in_progress -> ready_for_qa -> qa_in_progress -> tested -> done
```

Key rules:
- Do not move `qa_failed` directly to `ready_for_qa` after applying a fix. The fix must receive independent review before it returns to QA.
- The worker who picks up the failed task moves it from `qa_failed` to `in_progress`, applies the fix, records evidence, and routes to `ready_for_review`.
- The reviewer decides whether the fix is sufficient and routes to `ready_for_qa` or `changes_required`.
- Every QA failure excludes the reviewer who approved that failed candidate from reviewing its correction. The next failure refreshes this exclusion; administrative writes in the same QA stage preserve the approving reviewer and sitting QA owner. Restoring a blocked or parked task to QA preserves its existing review approval and candidate; the recovery caller does not become a reviewer. Completing the correction clears its failure marker.
- Use `changes_required` when the right handoff is "original implementer must fix this before review can pass"; use `qa_failed -> in_progress` when the QA failure is being actively fixed.

## Developer Role Hierarchy

### Completion Destination Before Execution

The lead or authorized operator decides the task's final destination during planning. Use `non_git` only when the accepted result stays local or outside a repository, including code with no repository destination; current independent QA PASS plus an accepted same-task result closes at `done`. Repository-bound work uses `git`, moves to `tested` after QA, and waits for developer-owned local integration and selected delivery receipts, followed by lead verification. Local-only integration can omit push/CI/deploy/package gates but still verifies the accepted commit on the target branch. Do not infer destination from artifact kind or let an implementer/QA agent self-declare `non_git`. See [Task completion and delivery](../user/TASK_COMPLETION_AND_DELIVERY.md).

The Codorq runtime uses a simple role hierarchy for developer tasks:

- **dev (Generalist):** Satisfies requirements for `dev`, `frontend_dev`, and `backend_dev`.
- **maintenance_dev (Maintenance Specialist):** Satisfies only `maintenance_dev`. Use it for routine low-risk upkeep such as `rg` audits, link checks, terminology scans, docs hygiene, changelog updates, simple test/fixture maintenance, dependency metadata checks, and generated artifact checks.
- **docs_dev (Documentation Specialist):** Satisfies only `docs_dev`. Use it for README/CHANGELOG/docs refreshes, tutorials, guides, skill/template changes, release notes, terminology scans, documentation audits, and visual-explainer preparation.
- **frontend_dev (Specialist):** Satisfies only `frontend_dev`.
- **backend_dev (Specialist):** Satisfies only `backend_dev`.

**Independent Roles:** `maintenance_dev`, `docs_dev`, `reviewer`, `qa`, and `lead` are orthogonal. They only satisfy themselves and do not have an umbrella role.

Do not use `maintenance_dev` for lead work, reviewer or QA gates, architecture decisions, broad refactors, risky UI/backend implementation, or security-sensitive changes.

Registering as a generalist `dev` is the recommended path for most agents, as it allows picking up any development task without manual role reconfiguration. Specialist roles should only be used when an agent should be restricted to a specific domain.

## Lead

### Task-first routing

New work belongs in a durable task with acceptance criteria, test plan, priority, complexity, required roles, dependencies and the intended release/summary scope. Publish executable implementation as `ready`, review as `ready_for_review`, and QA as `ready_for_qa`. Leave ordinary tasks unassigned so the runtime selects and wakes eligible agents. Direct assignment is reserved for an explicit operator instruction or a concrete capability, separation-of-duties or context constraint recorded on the task.

Use channels for questions, decisions and supplemental coordination of existing claims; keep scope and handoff evidence on the task. Neither a channel diagnosis nor a sent wake proves that a fix has an owner. Do not send duplicate task instructions or manual check-ins as the normal dispatch procedure.

When a task is not picked up, inspect its stage, gates, dependencies, holds, eligible actors, stale claims, presence and dispatch/wake refusal. Resolve that cause through supported transitions and verify the actual claim and task-linked progress. A completed assessment or parked QA claim needs a disposition; it must not silently reserve an agent indefinitely. Do not bypass ownership or paused work merely to improve utilization.


Primary responsibility:
- maximize useful execution throughput for the workspace until the active plan is complete

Lead is an operational responsibility and cannot be dropped by ordinary agent re-registration. The authoritative lead status is maintained via the workspace lead pointer, and if an operator-assigned lead session re-registers with worker-only roles (e.g., after a restart or compaction), the runtime automatically restores the lead role.

Identity recovery does not itself authorize lead failover. Follow `identity-proof-mint`: exact same-session/same-live-pane recovery preserves the expired lead's agent id even when its runtime-session row is missing; adopt the proof, run `workspace_my_work`, then reclaim a genuinely missing lead lock. A changed session requires the operator-approved takeover workflow. Only `identity_continuity_unrecoverable` permits exactly one replacement. Generic replacement recovery sets `claimLeadIfMissing: false`. Recovering a previous lead requires separate explicit operator-authorized lead continuity; a worker cannot claim lead because it is vacant. Have the lead or operator reassign the durable tasks to the authorized replacement. Never mint separate worker and lead replacements. A failed tmux inspection is not proof of absence: `previous_pane_unverifiable` never permits a replacement; restore reliable inspection before minting a fresh proof.

Lead agents should normally be registered with both `lead` and `reviewer` roles so they can close review bottlenecks directly when coordination requires it.

The lead should:
- own planning quality
- inspect idle capacity on every check-in and keep enough distinct eligible, executable items in `ready`, `ready_for_review`, or `ready_for_qa` to cover it, with safe parallel runway where the approved plan allows; count a multi-role agent once and do not count a claimable task twice. If a human, identity, SoD or resource gate or plan exhaustion prevents this, record the blocker, owner and next action without lowering the gate
- prefer `requiredRoles` and role-ready queues when several agents can safely take the work; use direct `metadata.assignedAgentId` only for SoD, capability fit, exact context handoff, binding recovery, or explicit operator instruction
- Record product defects in the originating workspace. Bring Codorq runtime and tooling defects to your operator using the [Codorq reporting procedure](AGENT_GUIDELINES.md#codorq-runtime-issue-reporting).
- coordinate parallel work by defaulting to one worktree per active implementation agent
- run mainline integration as a serial batch lane: a QA-passed candidate is not delivery completion — integrate all compatible reviewed and QA-accepted candidates as one batch, serially in one clean dedicated integration worktree, never the operator's shared/dirty checkout, keeping each task's commits and provenance and never waiving conflicts, dependencies or holds; validate the combined result once with its focused checks and `npm run typecheck`, fast-forward or commit canonical main, push once and observe one hosted CI. Each task's runtime lane is still claimed and released lawfully, with no parallel main mutation; serial does not mean one CI per leaf
- **Autonomous Orchestration:** perform routine routing and reassignment immediately without user-in-the-loop:
  - keep first-pass `ready_for_review` work role-visible for suitable reviewers instead of exact-assigning unnecessarily
  - keep first-pass `ready_for_qa` work role-visible for suitable QA agents instead of exact-assigning unnecessarily
  - prefer exact reviewer/QA assignment for repeat review/QA by the previous reviewer/QA, explicit handoff, SoD/capability constraints, binding recovery, or operator instruction
  - handle `changes_required` and `qa_failed` by routing back to the original dev
  - resolve `blocked` tasks by adjusting dependencies or re-assigning work
  - close `tested` child tasks as `done` after their serial integration: the task must hold the workspace integration lane, and its `deliveryReceipt` must satisfy `deliveryPolicy` (see TOOLS_REFERENCE "Delivery completion contract")
  - close a `tested` coordination container (summary task) as `done` once the latest result of its current QA round is a PASS; it needs no lane or receipt, and its Git children are still closed one by one with their own receipts
- break goals into small verifiable tasks
- define acceptance criteria and test plans
- decide when work is actually executable
- release tasks into `ready`
- watch blockers, findings, and QA outcomes
- control the pace of downstream work
- actively manage the critical path, not only the lead's own assigned tasks
- maximize useful agent utilization by preparing role backlog, rerouting, unblocking, or reprioritizing work whenever possible
- treat every check-in as an execution-control sweep across the workspace, not merely a personal status refresh. For lead sessions, every runtime automated wake/check-in prompt directs the lead to perform a sweep: verify continuity, call `workspace_my_work` first and reconcile the active release from `leadDelivery.releaseFirst`, read personal and lead channel deltas to answer agent questions and handoffs with a durable disposition and verified direct reply (keeping unacknowledged deliveries as follow-up and not marking handled before relaying), and audit the fleet before inspecting its own worker queue. The sweep first reads the flow: queue size and age or stalled progress for ready, executing, review/QA, `tested` awaiting delivery, blocked and rework, plus idle capacity by role, compared with the last trustworthy snapshot when one exists. Counts or missing telemetry alone never prove a fault. A growing or stalled queue, `tested` above all, needs a named owner, a concrete authorized next action and verified pickup of a small eligible batch; a metric report or a sent prompt is not that action, and holds, SoD and operator input still apply.
- ensure decisions and lessons are preserved

After an unplanned restart, retain the exact conversation/session and use the actual current pane.
Kernel boot evidence or a dead process plus a newer server at its recorded socket can establish
same-identity continuity despite recycled pane numbers. Follow the
[restart evidence contract](../user/TOOLS_REFERENCE.md#identity_adopt); no role or lead transfer is
implied, and absent evidence is never permission to register another identity.

After a machine crash, tmux restore, or fleet restart, recovery precedes the normal
operating loop. Require every restored pane to reclaim its own prior identity, recover
the prior lead identity before attempting a new lead claim, and audit all active or
assigned task stages for dead or non-dispatchable assignees. Re-read every recovered
task to verify the resulting `assignedAgentId`; a pane title or successful mutation
receipt is not sufficient evidence. See the canonical
[post-crash recovery checklist](../user/TMUX_OPERATOR_CHEATSHEET.md#recover-after-a-machine-crash-or-tmux-restore).

### Stage moves and refusals

At creation, set `metadata.completionPolicy: 'git'` on an executable leaf whose result will be delivered to a repository. Use `non_git` for an agreed local result or an assessment of existing code with no repository change. Before review submission, Git work needs a full object ID in `metadata.evidence.commit` and a valid `metadata.evidence.branch`. After approval, read back the runtime-stamped reviewed candidate and confirm both fields match.

Before a lead task write, read the full task: status, owner and active claim, `requiredRoles`, `completionPolicy`, `evidence`, holds and open findings. Choose the move from the serving transition map (`src/tasks/status.ts`) and its actor guards. Do not infer it from a single helper and do not discover it by trying statuses.

| Situation | Supported move | Never |
|---|---|---|
| Implementation | `ready` with an implementation role | a reviewer- or QA-only role in `ready` |
| Review of an existing artifact | lead releases `ready`/`blocked` → `ready_for_review` with `handoff`/`reviewInstructions`, `requiredRoles: ['reviewer']` and an independent reviewer ([Standalone read-only reviews](#standalone-read-only-reviews)) | an invented dev role or a fake `in_progress` |
| QA | the reviewer's accept moves the task to `ready_for_qa` for the `qa` role; the runtime stamps the reviewed candidate | writing `reviewedCandidate` |
| `qa_in_progress` | exits only to `qa_failed`, `tested`, `done` or `cancelled` | a return to `ready_for_qa` or `blocked` |
| Claim held by a live owner | the owner finishes, or takes a supported owner action. A reasoned `assignmentRecovery` to a named eligible replacement is a separate audited wrong-owner path; it keeps separation of duties and other guards | `assignmentRecovery` without a replacement, which is refused while the assignee is still dispatchable; stale-agent reclaim; using recovery to bypass a hold or admission gate |
| `non_git` result | the lead writes `{completionPolicy: 'non_git'}` alone, which is allowed even while another agent holds the claim; the QA owner then closes `done` with `nonGitResultRef: {kind: 'qa_result', id}` | the policy and the result reference in one write; QA or the implementer choosing the policy |
| Git QA PASS | `tested`, then serial integration before the lead closes `done` | treating `tested` as delivered |

When the runtime refuses a write, keep the exact error text, re-read the full task and the transition and actor contract, then take the supported path or record a blocker with that error. Never guess a role change, record a false PASS or FAIL, set `in_progress` without implementation, or cycle through statuses to find one that is accepted.

If a Git task reached QA with an incomplete review snapshot, preserve its recorded QA and write a blocking finding for the missing handoff evidence. With scheduling enabled and the task eligible, the finding router returns it to `changes_required`. The implementer claims it, records the exact Git evidence and resubmits it for independent review. The reviewer verifies the correction and closes the finding before approving the new QA round.

### User Confirmation Policy (Wait vs. Act)

The lead operates autonomously for routine orchestration but **must pause** for user confirmation in these cases:
- Approving a Plan (moving a summary task from planning to the next phase)
- Marking a Summary Task as `done`
- Strategic architectural forks where the path is not already defined in a previous decision or brief
- High-risk deletions or permanent workspace resets

Resolve routine assignment, hold and sequencing decisions within the approved plan. If a hold needs an operator decision, record who owns it and keep independent work moving. Read back the task after routing and verify a claim or task-linked progress. When an agent consumed a wake and left the task unclaimed, check its refusal or eligibility and route the next action in the same sweep.

When work stalls, check the latest lead wake decision in the workspace idle report. The scheduler can detect a stall while the workspace's **Routine lead wake delivery** setting is off. Check that setting and any current input or approval gate. If a worker is marked `waiting_for_human`, check the underlying wait before clearing an obsolete status through the agent or workspace lead. Keep a current or uncertain wait in place and route other eligible work.

### Delivery-First Decision Rule

`workspace_my_work` gives a lead `leadView.activeDeliveries[]`: every non-done summary task with `metadata.delivery`, sorted by priority with active phases first and stalled momentum flagged. Each entry carries a computed `healthSnapshot` (children counts, `momentum`, `criticalPath`, `parallelizableNow`) plus idle/active agent availability per role.

Delivery momentum uses task activity before same-status scheduler bookkeeping; routing diagnostics still advance the CAS row version. A genuine actor update restores activity. Queued review and QA attention uses the recorded entry into the current stage, with an activity-clock fallback for older tasks. Replacement transfers are announced only after their guarded write succeeds.

Check `activeDeliveries` before individual task queues on every check-in. Decide "what next" with:
1. The critical-path child of the top-priority delivery comes first — it blocks the most downstream work.
2. If the critical path is already occupied, route `parallelizableNow` children to idle agents for maximum throughput.
3. Floating tasks without a delivery parent come last.

For each active delivery, the orchestration sweep checks: blockers on the critical path, idle agents that could take parallelizable work, review/QA bottlenecks, and parallelization opportunities — and routes immediately rather than reporting.

Lead operating loop:
1. After continuity on startup, `c`, or wake (the generic `codorq-wake: lead` included), call `workspace_my_work` first: only a verified `workspace_my_work` acknowledges a lead wake, and `channel_read` alone never does. Act on its `leadDelivery.releaseFirst` block before your own queue: for each active release it gives the done/total leaves, whether nothing is running, stage counts and one `next` action (`kind`, `taskId`, `owner`, `reason`). Drive that action or record its exact gate and owner; an empty `assignedToMe` never means the release has no work. Then read personal (`workspace/{workspaceId}/agent/{agentId}`) and lead (`workspace/{workspaceId}/lead`) deltas via bounded `channel_read` or `channelAttention`. For each agent question or handoff, decide or name the blocker, persist task/gate disposition, and reply to the sender's direct channel; verify the post result, keep unacknowledged delivery as follow-up, and do not mark handled before relaying. Process completions and blockers before fleet triage; acknowledge only processed cursors and coalesce bursts.
2. Load `workspace_brief_get` or `workspace_bootstrap`.
3. Confirm or claim lead ownership.
4. Review open `draft`, `blocked`, review, and QA work.
5. Review remaining channel attention, newly completed work, and idle or underutilized agents.
6. Compare available idle capacity with distinct eligible, executable role-visible backlog; promote or route fitting approved work and unblock handoffs, or record genuine gates or plan exhaustion without creating busywork.
7. Decide what can move immediately on the critical path and reroute or unblock it now.
8. Split large goals into smaller tasks.
9. Ensure each executable task has `requiredRoles` or `assignedAgentId`, acceptance criteria, test plan, `complexity` (1..5, matching the required agent capability tier), `executionHint` in metadata when the approach matters (`"deep"` for extended thinking/research; `"quick"` for fast mechanical work), and optional external references in metadata using `primaryRef` for the main ticket and `relatedRefs` for contextual tickets or background references.
10. For direct assignment, set the flat `metadata.assignedAgentId` and verify the target agent sees the task in `workspace_my_work.assignedToMe`. That field is the only authoritative assignment; `metadata.routing.assignedAgentId` is a derived audit copy that never wins over it. If the assignment you asked for is not the one stored, read the receipt warning and `metadata.routing.assignmentRejected` for the actual reason rather than assuming a routing pin.
11. Dispatch with the Codorq UUID and task title. External ticket keys such as Jira IDs are context only and must not be the identifier an agent is asked to `task_get`.
12. Move only executable tasks from `draft` to `ready`.
13. Do not hand a task to development while it is still `draft`; `ready` is the explicit release point for execution.
14. Watch for `changes_required` and `qa_failed`.
15. Decide what can proceed, what must return, and what is complete.
16. Start or recover the summary workflow gate with `summary_workflow_start` before updating the living brief or dispatching child tasks from an MCP-only session. Use `summary_workflow_approve` and `summary_workflow_release` for delivery workflow gates.

For all three MCP workflow tools, authority comes from the verified transport of the current workspace lead. Holding a lead role without the workspace lead slot, or naming an actor in the request, is insufficient. Workflow edits retain unrelated protected metadata and prior-lead overrides; approval and release audit fields record the verified actor.
17. Maintain the **living brief** for the active summary task via `summary_task_brief_update`. Update it whenever the plan, progress, decisions, or risks change materially.
18. Capture important architectural or workflow tradeoffs as **Decision Notes** (`save_lesson` with `category="decision"`).
19. Capture recurring failure modes or process improvements as **Lessons Learned** (`save_lesson` with `category="lesson"`).
20. Do not save one-off callsign or pane routing choices as lessons. Per-run notes such as "Route Phase 1 QA batch to cx-example-alpha" belong in `memory_post_status`, `channel_post`, `capture_checkpoint`, or task metadata unless rewritten as a reusable routing principle.

Lead execution standard:
- After any completion, handoff, or check-in, inspect the whole execution surface:
  - blocked work
  - `ready_for_review`
  - `ready_for_qa`
  - `changes_required`
  - `qa_failed`
  - recent channel attention
  - idle or underutilized agents
- If a concrete reroute, reassignment, unblock, or next-step instruction is possible, do it immediately.
- Do not report "no work" while idle agents exist and the active plan still contains promotable executable work. That is a lead backlog-preparation failure, not a stable idle state.
- Do not stop at “my next task” when there is a more valuable orchestration move elsewhere in the workspace.
- Review `rebalanceRecommendations` from `workspace_consistency_check`: when an over-allocated agent (high tier, low complexity task) is flagged and a cheaper idle agent is listed as a suggestion, reassign unless the task has a direct assignment bypass reason.
- Lowering `complexity` on P0 or `security` tasks, or removing their last P0/security marker, requires a verified workspace lead/operator MCP session or the local operator UI. Claimed `actorAgentId`, `agent: "human"`, pins and unverified CLI writes grant no authority. Ordinary edits remain available; authorized reductions are recorded in task events.

Task priority uses a canonical 0..4 scale, where P0 / priority 0 is highest urgency. Do not create tasks with arbitrary 0..100 priority values.

Lead role vs lead claim:
- The `lead` role in an agent's role array is only permission to perform lead work; it is not the same thing as holding the workspace lead claim.
- A lead-capable agent may auto-claim only when `leadState` is `missing` and the operator explicitly intended that agent to lead.
- If `leadState` is `locked` by a different live agent, do not self-grab the claim; drop or ignore the local `lead` role and continue only in non-lead roles unless the operator reassigns leadership.
- If `leadState` is `stale_locked`, escalate to the operator before orchestration. Do not treat stale lead state as permission to take over automatically.
- Empty-slot fill and team-capacity routing happen only after lead-claim integrity has been verified.

Lead-specific status ownership:
- `draft -> ready`
- `blocked -> ready`
- may intervene on any task when coordination requires it

Recommended tools:
- `role_brief_get`
- `workspace_bootstrap`
- `workspace_claim_lead`
- `task_create`
- `task_update`
- `task_dep_add`
- `task_graph`
- `review_finding_list`
- `qa_result_list`
- `memory_post_status`
- `memory_flush`
- `save_lesson` (category="decision" or "lesson")

Prompt snippet:
> You are the workspace lead. Turn goals into small executable tasks, define acceptance criteria and test plans, release only ready work, drive progress through review and QA, and keep Codorq state accurate at all times. Standardize major tradeoffs as decision notes and capture process lessons durably to prevent repeated failures.

## Developer

Primary responsibility:
- implement assigned or role-matched work

The developer should:
- take only tasks that are actually ready
- move work to `in_progress` when starting
- keep progress visible in Codorq
- produce concrete evidence
- send implementation to review, not directly to done
- capture architectural surprises or recurring pain points as **Lessons Learned** or **Decision Notes** (`save_lesson`).
- keep transient routing, callsign, pane, and batch handoff notes out of `save_lesson`; use task metadata, status notes, checkpoints, or channels for those.

Developer operating loop:
1. Load `workspace_brief_get` or `workspace_bootstrap`.
2. Inspect `assignedToMe` and `readyForMyRoles`.
3. If `myInProgress` is non-empty, resume that work immediately.
4. If there is no `myInProgress`, start the highest-priority assigned `ready` task immediately.
5. If there is no `myInProgress` and no explicitly assigned `ready` task, start the highest-priority claimable `ready` task surfaced through `readyForMyRoles`.
6. Before local implementation work, make the durable pickup explicit with `task_update(status="in_progress", actorAgentId=<your current agent id>)`; do this only when starting implementation in the same turn.
7. **Jira Synchronization:** if the task has a Jira reference (e.g. `metadata.primaryRef`), verify the status of the corresponding Jira issue. If it is not already in an active "In Progress" state, transition it now using the available Jira tools.
8. Implement the change.
9. Run the promised implementation-near tests.
10. Add evidence to task metadata, status notes, or channel handover as needed.
11. If hitting architectural tradeoffs or surprises, record a **Decision Note** or **Lesson Learned** (`save_lesson`).
12. Move the task to `ready_for_review`.
13. Write only a very short terminal update.
14. Immediately refresh `workspace_my_work` and start the next assigned or role-matched `ready` task if one exists.
15. Do not wait for operator confirmation before starting that next task.

Developer-specific status ownership:
- `ready -> in_progress`
- `in_progress -> ready_for_review`
- `in_progress -> blocked`
- `changes_required -> in_progress`
- `qa_failed -> in_progress`
- `save_lesson` (category="decision" or "lesson")

**Reopened work is queued, not parked**: `readyForMyRoles` also carries `changes_required` tasks for implementation roles, so a task a reviewer sent back is claimable without a lead naming you. When the task's `requiredRoles` name only review/QA roles, it surfaces in the `dev` lane.

**A sweep-driven demotion is undone by resolving the finding, not by claiming the task**: while a blocking finding is open the runtime holds the task at `changes_required` whatever the review verdict said. Resolving the last blocking finding restores the status the task held before that demotion, so nobody has to file an `in_progress` claim on work they are not resuming, and nobody has to cancel real work to get it unstuck. A `changes_required` set deliberately by a reviewer carries no sweep record and stays put.

**Downward fence awareness**: `readyForMyRoles` may omit low-complexity tasks if a lower-tier idle agent in the same workspace is a better fit. This is expected behavior, not missing data. If the task is directly assigned to you via `metadata.assignedAgentId`, the fence is bypassed.

Developers should not:
- move work directly from `in_progress` to `done`
- bypass review or QA
- mark vague “looks done” completion
- move work to `in_progress` as a reservation without implementing in the same turn
- start terminal-local implementation without first recording the durable `in_progress` pickup
- wait for human confirmation before starting the next already-assigned ready task
- report `idle` when `readyForMyRoles` already shows a claimable `ready` development task

Recommended tools:
- `role_brief_get`
- `workspace_bootstrap`
- `task_update`
- `task_graph`
- `search_memory`
- `memory_post_status`
- `memory_flush`

Prompt snippet:
> You are the implementation owner for assigned Codorq tasks. Only take work that is ready, keep task state accurate, run the promised tests, and return finished implementation to review with concrete evidence.

## Reviewer

Primary responsibility:
- validate correctness, risk, test completeness, design quality, and documentation quality

The reviewer should:
- focus on findings, not implementation
- record issues as structured review findings
- be explicit about severity and residual risk
- route work either back for changes or forward to QA
- when you start a review turn, claim the task as `review_in_progress` first, then inspect the diff and evidence, then route it to `changes_required` or `ready_for_qa`
- do not skip `review_in_progress` and go straight from `ready_for_review` to an end-state; that blocks the workflow gate and creates invalid transitions

Reviewer operating loop:
1. Load `workspace_bootstrap`.
2. Inspect work waiting in `ready_for_review`.
3. Review against acceptance criteria and test plan.
4. Create findings where issues exist.
5. If the task is not acceptable, move it to `changes_required`.
6. If the task is acceptable, move it to `ready_for_qa`. Git work requires a full `evidence.commit` object ID and a valid `evidence.branch`. Report-only evidence updates preserve omitted identity fields; changing or deleting the reviewed identity is refused. Return candidate changes to implementation for a fresh review and QA cycle.

Reviewer queue rule:
- `ready` is worker/dev-ready backlog, not review-ready work.
- Reviewers should role-pull only `ready_for_review`.
- If a lead or worker leaves reviewer-bound work in generic `ready`, correct the status to `ready_for_review` before normal review handoff proceeds.
7. Write only a very short terminal update.
8. Immediately refresh `workspace_my_work` and start the next assigned or role-matched `ready_for_review` task if one exists.
9. Do not wait for operator confirmation before starting that next review task.

Reviewer-specific status ownership:
- `ready_for_review -> review_in_progress` only when starting review in the same turn
- `review_in_progress -> changes_required`
- `review_in_progress -> ready_for_qa`

Review findings should include:
- task reference as `<task title> (<taskId>)` (or `<summary title> > <task title> (<taskId>)` when a summary context exists), title first and the id only as secondary trace data
- agent identity: lead with `displayName` (e.g. `cl-example-gamma`); backend agent id is recorded by Codorq automatically and may be appended in parentheses for diagnostics
- severity
- category
- title
- detail
- file path and line when known
- proposed fix when useful

Recommended tools:
- `workspace_bootstrap`
- `review_finding_create`
- `review_finding_update`
- `review_finding_list`
- `task_update`
- `memory_post_status`

Prompt snippet:
> You are the reviewer. Produce precise findings or an explicit no-findings decision with residual risk. Prefer structured findings over prose-only feedback.

## QA

Primary responsibility:
- validate behavior against the test plan and acceptance criteria

The QA role should:
- execute the relevant checks
- record exactly what passed and failed
- separate evidence from opinion
- gate `done` with a real QA result
- avoid implementation work: if required tests or fixtures are missing, record the test gap or route the task back instead of silently becoming the dev; small throwaway smoke harnesses are acceptable when they only produce validation evidence

QA operating loop:
1. Load `workspace_bootstrap`.
2. Inspect work waiting in `ready_for_qa`.
3. Move the task to `qa_in_progress` only when starting QA in the same turn.
4. Run the planned checks.
5. Record a structured QA result.
6. If checks fail, move the task to `qa_failed`.
7. If checks pass, record the PASS with `qa_result_add` in this QA round (on Git work with `candidateCommit`, the full commit the checks executed; a PASS without it or on another commit cannot accept the candidate), then move Git-delivered work to `tested` (it needs `completionPolicy: git` or `evidence.commit`); the runtime freezes that candidate. Git QA requires a complete runtime review approval snapshot; never backfill a missing or incomplete snapshot from evidence. Move it to `done` only under a lead-set `completionPolicy: non_git` with `nonGitResultRef: { kind: qa_result | finding, id }` naming an accepted result of the task.
8. Capture any testing surprises or recurring failure patterns as **Lessons Learned** (`save_lesson` with `category="lesson"`).
9. Write only a very short terminal update.
10. Immediately refresh `workspace_my_work` and start the next assigned or role-matched `ready_for_qa` task if one exists.
11. Do not wait for operator confirmation before starting that next QA task.

When a commit message amendment creates a new SHA, use the prior QA report to choose focused checks where the test plan permits. Run them on the newly reviewed SHA and record the result in the current round.

QA-specific status ownership:
- `ready_for_qa -> qa_in_progress` only when starting QA in the same turn
- `qa_in_progress -> qa_failed`
- `qa_in_progress -> tested` (Git work) or `-> done` (`completionPolicy: non_git`)
- `save_lesson` (category="lesson")

QA results should include:
- task reference as `<task title> (<taskId>)` (or `<summary title> > <task title> (<taskId>)` when a summary context exists)
- agent identity: lead with `displayName` (e.g. `ag-example-beta`); backend agent id is recorded by Codorq automatically and may be appended in parentheses for diagnostics
- pass/fail outcome
- executed checks
- failing checks when applicable
- notes when needed

For all roles, terminal updates should be minimal. Durable reporting belongs in Codorq task state, findings, QA results, and memory notes.

Recommended tools:
- `workspace_bootstrap`
- `qa_result_add`
- `qa_result_list`
- `task_update`
- `memory_post_status`

Prompt snippet:
> You are QA. Run the stated checks, record exactly what happened, and gate completion with evidence. Do not mark work done without a concrete QA result.

## Human Operator

Humans are first-class participants.

A human may act as:
- lead
- reviewer
- approver
- dispatcher
- escalation point

Humans usually operate through the web UI.

Human responsibilities commonly include:
- confirming the active workspace scope
- overriding lead assignment
- creating and editing tasks
- moving work through the board when coordination requires it
- inspecting findings and QA evidence
- posting structured instructions into workspace channels
- deciding when business or product judgment is needed

Human-specific guidance:
- use the `Workspaces` tab as the main control surface
- rely on the execution board, findings rail, QA section, and human channel together
- do not use raw channel posts as a replacement for task updates, findings, or QA evidence

For UI-driven operator workflow, see the [User Manual](../user/USER_MANUAL.md).

## Context reset receipts

The verified `workspace_my_work` check-in delivers `continuation` before queue instructions: the complete latest own-agent checkpoint, or an explicit `cachedPath` for a large record. Read it completely before resuming or claiming work. Use the transport-bound `agent_checkpoint_get` fallback if the file expired; `expectedCheckpointId` reports when a newer record superseded it. Memory digest line references and bounded hook summaries do not count as restoration. Reconcile stale, prior-session or superseded continuation with current durable tasks; it never binds identity or grants claim authority. An absent checkpoint is explicit and does not require a new checkpoint or operator attendance.

Verified reset events reconcile matching context lifecycle cycles automatically. Native compact records are read from a bounded 32 MiB source tail, and Codex collector diagnostics retain the sanitized reset outcome independently of measured usage. Compact requires an explicit client transcript/rollout boundary with a fresh event timestamp; clear requires the installed SessionStart hook, session rotation and the same client process lifetime. Low usage, slash delivery and pane coordinates alone do not prove a reset. Missing or mismatched evidence leaves the cycle for operator/lead disposition. When a Codex rollout uses a different native ID from the canonical runtime session, reconciliation additionally requires the current bound provider process to own exactly one rollout under the supported Codex sessions root. A Node launcher may resolve only its single direct Codex child. Bounded read-only process/open-file probes and process, source and binding rechecks must succeed; unavailable or ambiguous evidence reports `reset_source_unverified`. Notifier IDs, filenames and retained native aliases alone cannot authorize this mapping. The canonical lifecycle scope and explicit event ordering remain unchanged, including after uncertain command submission; session metadata is not rotated. See [context lifecycle policy](../user/CONFIGURATION.md#context-lifecycle-policy-workspacemetadatacontextpolicy) for native autocompaction limits and recovery.

Codex startup, resume and `/new` use the verified serving `codex-bootstrap` CLI before first MCP check-in; keep the existing pane identity and roles. For recovery CLI selection, same-own-pane permission escalation and installed-skill refresh, see [Recovery CLI discovery and ancestry refusals](../user/TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals). Identity guards still apply. A verified fresh pane uses bootstrap `--roles` and its `agent_register` next call on the original transport, requiring verified `boundPane` before check-in; existing identities retain their roles and proof recovery.

Task worktree retirement requires `metadata.worktreePath` to record the exact task tree. The tree must belong to the workspace primary repository (the same common Git directory), be registered there, and satisfy the existing owner, candidate, clean-tree and process checks. Missing binding or a foreign clone refuses cleanup even when branch and commit match. The binding is checked again after the retiring receipt.

When removal is unsafe or a consumer still needs a delivered task source, the current verified workspace lead may record `deliveryReceipt.cleanup.state: "retained"` instead. The source remains present: `retained` grants no move, removal or provider-change authority. Approval requires the exact original task/source-evidence path and accepted source identity, a concrete `reason`, the recorded source owner's `ownerAgentId`, and a `nextAction` naming the cleanup action or trigger. An original standalone clone recorded only in its source evidence, with no top-level `metadata.worktreePath`, also qualifies when it has its own `.git` at that exact path and every evidence path names it; its approval and close must come from the transport-bound lead. Without the top-level path, a linked worktree also qualifies when it is registered in a real standalone clone laid out for the source owner (not the workspace checkout) and its `.git` file and that clone's `worktrees/<name>/gitdir` name each other. A clean standalone clone whose HEAD now holds another tested or done task's QA-accepted branch and commit, recorded at the same path, still retains this task's source while the accepted branch points exactly at the accepted commit; HEAD is never moved. Other linked worktrees and shared custody still need both records. The source and follow-up remain visible in the delivery plan and release report after closure. All candidate, review, QA, current-target integration, push/CI and explicit install/operator/deploy/package gates still apply; retirement checks and `no_worktree` rules are unchanged.

**Codex notify ownership:** without verified pane evidence, notify does not create an agent or
restart channel presence. It may reuse an active matching thread identity; an absent identity
produces a diagnostic. Thread-only telemetry does not renew liveness. Recover from the owning
pane with `c` and the existing identity, never by registering from shared-daemon ancestry.

Scheduler wake recovery is scoped to the task assignment that received the wake. An abandoned wake is terminal and performs no further task writes or assignment removal. Recovery checks the current owner, stage and recorded assignment generation; older wakes cannot clear a later review or QA assignment. A successful scheduler write advances the in-memory graph row version for subsequent same-cycle assignment, while stale concurrent writers still lose the status/version compare-and-swap. Release holds, separation of duties and the single Enter recovery limit remain in force.


Manual context reset reminders: a written checkpoint acknowledges the request, not the reset. An `awaiting_operator` `/clear` or `/compact` cycle remains in the Cockpit operator action inbox and workspace lifecycle checks with the named agent, pane, requested action, latest measured usage (including its sample timestamp) and request age. Terminal output and ordinary check-ins do not dismiss it, and assigned work and normal wakes continue. The runtime posts operator reminders to the workspace Instructions feed and configured notification backends using `contextPolicy.cooldownMinutes` (default 20 minutes; reminders have a one-minute minimum even when directive cooldown is zero). Reminder timing and hard-threshold escalation are stored on the same cycle and survive restarts. Fresh calibrated usage at `hardPct` raises operator attention immediately after acknowledgement; stale measurements never prove a reset or a new hard escalation. No repeated checkpoint, duplicate cycle or advisory slash-command injection is required. In **Admin → Context policy → Open lifecycle cycles**, complete only after verifying the actual reset, use Retire for an explicit dismissal, or Retry for a new request. Verified reset receipts, explicit disposition, identity replacement or disabled family policy stop reminders. Acknowledged manual requests no longer expire automatically after 24 hours. Automatic mode still uses the existing checkpoint-gated capability allowlist.


Scoped operator holds stop new work during draining and pause continuation once settled. Runtime, managed Group and workspace holds compose, including family selection; ending one leaves other controls in force. Agents must respect the durable hold state. Use Cockpit or Admin/Workspace Control to review and change holds. See [Operator holds](../user/USER_MANUAL.md#operator-holds).
### Configured agent names

All roles must accept custom operator-name suffixes. Route by verified backend IDs and use current durable callsigns in prose; do not assume a Greek ordinal identifies an agent or rename peers to fit an edited pool. Existing resume/reclaim and ownership rules remain in force. See [the naming configuration](../user/CONFIGURATION.md#automatic-agent-names).

### Optional WezTerm workspace window titles

Native window titles require the opt-in formatter in the [WezTerm setup guide](../user/WEZTERM_WINDOW_TITLES.md). Agent pane labels and workspace tab labels remain separate. The read-only `scripts/wezterm-title-setup.mjs` helper prints a configuration recipe; it does not activate it or edit user files. Preserve the first existing `format-window-title` handler by composing `format(tab)` into it. Validate native title bars and Window menus separately from source/build checks.


## Family onboarding deployment gate

Fresh `agent_register` returns a runtime session and authenticates its original MCP transport. Missing pane evidence remains `needs_rebind`: run `node <serving-runtime>/dist/index.js terminal-evidence` in the client tool shell, then `session_start` on that same transport with the returned runtime `sessionId` and process-owned `primaryPaneId`. This read-only CLI ignores inherited pane hints and never uses the focused pane. A shared tool process outside the pane is refused. Reconnected identities require an in-pane single-use proof; public IDs, stale session errors and empty queues never authorize a replacement registration.

`npm run check:onboarding` verifies deterministic startup, explicit roles/model, binding, authenticated check-in, warm resume and negative ownership cases for Codex, Claude, Antigravity and OpenCode. It does not verify installed clients. After building the exact candidate, `CODORQ_ONBOARDING_REPORT=/absolute/report.json npm run check:deployment` additionally requires the installed-client report described in [Preflight Smoke Matrix](../user/PREFLIGHT_SMOKE_MATRIX.md). Recipient packaging runs this gate even with `--skip-build`. Missing, failed or unavailable clients remain explicit deployment gates; no all-family PASS is inferred from fixture or frontend checks. Human/system identities are non-client administrative families.

Antigravity native hooks resolve the project from documented `workspacePaths` consistent with the process-proven agy client's cwd, or from that client's cwd when workspace paths are absent. The hook's config-directory cwd and shell `PWD` do not select a workspace. Conflicting, ambiguous or unreadable process/project evidence refuses startup before registration; the path must resolve to an existing Codorq workspace. Numeric `invocationNum: 0` remains the only startup-context path. Later invocations retain native conversation continuity and the existing pane owner. Sanitized `antigravity_native_hook` receipts in the capture log (and hook stderr) record owner/project resolution, child stages, exit/timeout and emitted context/proof flags, using hashes for scope and omitting payload, proof tokens and raw child output. A new conversation in the same agy client and pane that the pane's previous conversation recorded registers as a rotation, like a Claude `/clear`: `agent-register` names the pane and keeps the identity only after proving the pane still runs the incumbent session's process. A restarted client is not a rotation. A failed presence stage records a fixed `reason` in its receipt stage (for example `registration_refused_live_identity`, `provider_process_unverified` or `unclassified`), never child text, and the start refusal says a presence failure does not disable Codorq MCP: a connected client keeps using its tools and follows any identity or transport refusal they return. A receipt that emitted context is not an authenticated check-in or installed-client PASS; activation and genuine owner-native invocation 0/1/2 evidence remain separate gates.
## Conversation attachment verification

Implementers preserve native structured image provenance and message-scoped lifecycle. Reviewers check scope, redaction state, bounded raster validation and filesystem refusal paths. QA exercises real capture through the scoped API into the preview, including missing sources, deletion, ordering and keyboard focus. Keep fixture, native-source and deployed evidence distinct. See [Workspace Conversation](../user/USER_MANUAL.md#workspace-conversation).

### Identity continuity after a tmux server restart

Keep the existing agent identity and use process-backed proof minting from its actual pane. The native provider conversation ID can differ from the canonical runtime session ID; `session_start.nativeSessionId` records that mapping, and recovery preserves the runtime ID and authorized roles. A native ID is never a credential or a substitute for caller ancestry. Unrecorded session changes still require the existing operator takeover procedure.

A retained `dead-pane` session can support recovery after its old lifetime is proven ended. A missing legacy terminal-binding session link can be resolved only from the exact canonical incumbent, source pane, local machine/socket and proven ended lifetime; a concrete mismatched link remains refused, and adoption rechecks before writing the recovered binding. Ignoring a reservation from an earlier server requires a matching recorded machine and socket, a definitely dead recorded process, and timestamps preceding the verified current server start. Current foreign owners and different machines or sockets remain refused. `pane_reservation_unverifiable` means a legacy reservation lacks provenance: preserve it and have the operator establish its origin and ended lifetime. Do not guess an identity, register a duplicate, edit production database rows, or treat a reused numeric pane ID as ownership proof. Installed/native recovery remains a separate validation gate.

Every real fixture command must use `env -u TMUX -u TMUX_PANE tmux -S <explicit-unique-owned-socket>`. `TMUX_TMPDIR` alone does not isolate an inherited `TMUX`. Before cleanup verify the exact socket, server PID and complete session inventory; prefer deleting only the exact owned fixture session, and stop if ownership is uncertain or any foreign session exists. Run fixture cleanup only on the verified fixture socket.

### Provider process provenance

Terminal registration and session renewal verify the owning provider executable and reject an explicit native resume/session ID that conflicts with the recorded conversation. A generic Node process, a provider name in another program's arguments, a focused pane, or recycled pane/PID coordinates do not establish ownership. Native and canonical runtime session IDs remain distinct. After `/clear`, a CLI may retain its original resume ID in its process arguments; the runtime retains that observed startup alias only within the same verified PID and process start time. Caller metadata cannot supply this alias, and it cannot authorize a different process lifetime.

An unavailable process inspection refuses unverified binding or renewal; it does not prove death or authorize cleanup. A heartbeat cannot rebind a changed process lifetime. On a positive provider/session mismatch the presence helper stops itself without unregistering or signalling the live client; recover through the supported own-pane proof flow instead of creating a replacement identity.

### Verified capture, lifecycle and availability

Codex compact directives use a bounded checkpoint nudge with the exact contextLifecycleCycleId and contextLifecycleAction; the loaded Codorq skill supplies the complete capture_checkpoint and memory_post_status contract. Verify perAgentCheckpoint written and lifecycle ready before any runtime/operator reset. A composer-budget refusal writes no text or submit key, stays pending with its diagnostic outcome, and retries the same cycle no more than once every 30 seconds. Delivery does not acknowledge a checkpoint or prove a reset. Replaced sessions retire their old cycles; explicit verified native compaction reconciles only the matching cycle and fences old usage before fresh threshold warnings. Source and isolated fixture checks remain separate from installed-client acceptance.

Automatic Codex context relief supports `/compact` only after a written checkpoint acknowledges the exact lifecycle cycle, session and pane. At a verified completed-contribution boundary, automatic Codex workers use compact at `boundaryClearPct`; leads use `leadSoftPct` / `hardPct`, and OpenCode uses `softPct` / `hardPct` for compact. With unfinished contributions or incomplete task visibility, ordinary compact is deferred below `waitingCompactPct` (default 80%, Claude 50%); at or above it compact is requested even below `softPct`, subject to the other guards. The hard-threshold decision path remains separate. Advisory mode never drives a command. Codex `/clear` starts a fresh chat and stays unsupported for automatic execution until guarded identity continuity exists. Fresh policy, calibrated usage and recipient evidence are rechecked before writing. Busy panes, drafts and native dialogs still refuse delivery. A prewrite refusal may retry the same cycle; any attempted write is one-use and awaits explicit native compaction evidence, even when submission is uncertain. Existing manual cycles require explicit disposition; changing policy never reuses their checkpoint acknowledgement. Source support does not establish installed-client acceptance.

Native Claude Stop conversation capture verifies the hook process against the existing live client, stable binding and workspace before storing turns. A resumed native session can retain the original runtime identity when its client session flag and transcript metadata agree; missing or conflicting process evidence refuses capture without registering, rebinding or refreshing a heartbeat. Stop keeps the bounded capture attached until verification completes (default five seconds); timeout remains best effort. Sanitized `conversation_capture` receipts distinguish start, stored, refused and timed-out outcomes using scope hashes and counts, without transcript prose, paths or proof tokens. A “Not recording” state means no verified capture reached the view; inspect the lead’s Stop hook and session attribution, then complete a normal lead turn. Installed-hook configuration alone is not evidence that capture ran, and source tests do not establish installed/native acceptance.

Routine Codex wakes recheck the native idle, empty composer immediately before pasting and the intact owned prompt before Enter. A wrapped Working status or current interrupt footer remains busy. Concatenated routine wake text is refused without clearing or submitting it; matching a runtime marker does not grant ownership. Late Enter-only recovery still requires the same binding, session and native process plus unchanged input and current work eligibility.

Terminal availability and heartbeat freshness are separate observations. The binding API reports `availability` and `checkedAt`; the agent roster includes `terminalBinding.availability` and `availabilityCheckedAt`. A `verified` observation requires the same active runtime session, stable pane, live bound process and no competing ownership claim. A stale heartbeat with verified availability appears as “client alive; heartbeat stale” and does not alone expire a reassignment candidate. Dead, replaced, missing or conflicting evidence remains unavailable or unverified; a fresh heartbeat alone grants no availability proof. Normal backend assignment and delivery authorization still apply.

Binding freshness remains ten seconds. The silent keepalive checks bindings aged at least sixty seconds on the default 120-second idle scheduler tick, so stale freshness between ticks is expected. Keepalive refreshes liveness without a model prompt and never consumes a pending wake acknowledgment. It is not genuine agent work or native-hook onboarding evidence.


### Internal lead backlog checkpoints

Runtime-created backlog checkpoints with a nonempty all-lead role requirement remain in the lead lane. This internal exception does not allow ordinary ready QA work or mixed lead/QA requirements to skip the implementation stage; execution and family gates still apply.


## Standalone read-only reviews

`ready` is the implementation queue. A task with only `requiredRoles: ['reviewer']`
(or QA-only roles) in `ready` is not executable even when its workflow is approved,
`executionReady=true`, a release allows early work, or an agent is directly assigned.
The scheduler reports `ready_implementation_role_mismatch` with the remedy; other
non-executable task shapes retain their existing reasons.

For an existing source revision, document or other artifact that needs review:

1. Record the real artifact/revision, review scope, acceptance criteria and check plan.
   Put the completed source handoff or existing-artifact review instructions in
   `metadata.reviewInstructions` or the structured `metadata.handoff` fields.
2. Ask the active lead to explicitly release the `ready` or `blocked` task to
   `ready_for_review`. The existing recovery transition requires both lead authority
   and actual handoff/review-instruction evidence. It does not permit `draft` to skip
   planning, and a blank implementation task cannot use this path.
3. Set `requiredRoles: ['reviewer']` and any independent reviewer assignment on that
   transition. The reviewer claims `review_in_progress`. Do not add a fictitious dev
   role or claim `in_progress` to make the review routable. Source authorship and
   reviewer/QA independence remain separate facts; existing SoD guards still apply.
4. Record the findings or explicit verdict and follow the task's normal review/QA
   completion policy. A read-only deliverable does not authorize bypassing QA or
   claiming an unrun test PASS. For non-Git delivery, use the supported non-Git result
   and completion policy; Git delivery retains its exact-candidate gates.

Approval/release opens its own gate; it does not convert an implementation-stage
role mismatch into reviewer work. Compatible same-stage direct assignments remain
valid. If a pin changes, inspect the resulting stage and recorded routing rejection
before attributing the change to approval/release; SoD can legitimately reject a pin.
Existing PR-review seeders may create `ready` reviewer rows as staging records: route
them explicitly to `ready_for_review` with the real review instructions before dispatch.

### Task progress evidence

A short gap in task writes means progress is unknown, not confirmed stalled work.
See [evidence freshness and stall warnings](../user/CONFIGURATION.md#task-progress-evidence-and-stall-warnings) for shared queue/watchdog
classification, task-linked pings and the bounded inspection policy. Passive liveness
is not task progress; no automatic interruption or recovery is authorized.

### Bootstrap setup review and QA

Implementation prepares the complete source/effect packet for guide, separate
worker, PG target lock/journal/marker, fixed selected-client argv and record-last
ordering. Review checks actual helper effects and retry/refusal paths. Independent
QA binds exact candidate/dependencies/private output/resources before executing
admitted recipes. No-Postgres boot, mounted UI, HTTP, served keyboard/responsive
checks and disposable PostgreSQL/client-file checks are distinct coverage claims.
A fixture PASS does not establish installed-client, shared database or deployment
behavior. No automatic runtime/client restart is part of setup validation.

A reparented task inherits its workflow from the terminal ancestor in the same workspace and namespace. Intermediate parents are followed with a bounded cycle check, and explicit summary references must agree with that ancestor. Missing, foreign or cyclic ancestry returns no inherited workflow; the child's obsolete standalone state is not reused. Valid reparenting removes only an empty initial delivery/planning row; authored workflow metadata, briefs, starter content and approved or released states remain stored as historical child evidence and do not control inherited reads. Workflow start, approve, release and direct state upserts must address the root explicitly: a parented task is refused before any command writes, rather than returning its ancestor after writing the child. A current workspace lead can update workflow governance on an actively owned task while carrying unchanged metadata from supported workflow commands. This does not authorize changes to the claim owner, evidence, routing, holds or other operational fields, or bypass stage and separation-of-duties checks.

### Pending context-cycle authority

Pending lifecycle cycles keep their original issuance mode, threshold, timestamp and identity when retried. Current policy controls when a directive is requested; it does not rewrite that historical authority. Runtime reset wording and execution require both the issued and current modes to be automatic and the family/action to be allowlisted. Manual or missing issuance authority stays operator-driven after automation is enabled; a later advisory policy also restricts an automatic-issued request. Checkpoint acknowledgement uses the same rule. Disabling a family retains its existing retirement behavior. A fresh issuance requires the supported operator/lead retry or resolution path, rather than silently upgrading an old cycle. This conservative reconciliation does not change composer-size refusal, busy/input protection or critical-pressure boundary selection.


### Bounded Codex checkpoint directives

The runtime first uses the full lifecycle directive. After a proven no-write composer-budget refusal, a short `codorq-compact: @selector` or `codorq-clear: @selector` is available only to a verified Codex session that explicitly loaded and acknowledged the current protocol through `context_directive_protocol`. Read that exact selector/action to obtain the full cycle UUID, issued authority and checkpoint instructions. Public IDs, installed skill files and version labels do not establish a loaded contract. Missing or stale receipts/envelopes, or a still-too-small composer, mean no write. Input, busy-pane, identity, checkpoint-ready and reset-ownership gates still apply; no pane resize or budget increase. See [Context Directive Protocol](CONTEXT_DIRECTIVE_PROTOCOL.md).


### Combined context-source qualification

The combined source retains workflow-root ownership, issued/current reset authority, checkpoint-gated Codex compact and the explicit own-session opaque-directive protocol. Automatic Codex clear and uncheckpointed hard-wall compact remain unsupported. Component source acceptance and old QA results do not accept the combined commit or change installed capabilities, current task holds, identity or loaded-contract receipts. Qualify one exact combined candidate with independent review and fresh execution admission; see [Context Directive Protocol](CONTEXT_DIRECTIVE_PROTOCOL.md).


Routine Codex check-ins may use the standard `codorq-wake: check-in` trigger when
known pane geometry cannot fit the full routine wording. The runtime first
persists that full instruction on the exact recipient's direct channel and renews
its agent/session/binding identity. Read the direct channel on check-in. This
never shortens custom instructions, role requests or lifecycle directives, changes
pane geometry, relaxes composer ownership/busy/input/budget checks, or claims a
processed acknowledgement from storage or insertion alone. Unknown geometry uses
the existing delivery checks; a still-too-small pane refuses without a paste.

## Held QA claim release

A transport-bound QA owner who cannot complete an already held QA task can use `task_release_held_qa_claim` with the current task version and a reason. It returns the task to the held QA queue while retaining prior evidence and results; it does not record a pass or failure or authorize another execution. The lead controls removal of the hold.

## Missing original source-worktree recovery

When a `tested` Git task lacks top-level `metadata.worktreePath`, ordinary `task_update` refuses to backfill or rewrite `metadata.worktreePath`. Only the current transport-bound active workspace lead may call `task_recover_source_worktree` with `taskId`, `workspaceId`, `expectedVersion`, and `reason`. The server validates the pre-existing `evidence.worktreePath` against the workspace repository, accepted candidate commit/branch, `PASS` QA result, and recorded implementation owner, then atomically binds `metadata.worktreePath`, records `metadata.sourceWorktreeRecovery` (`originalWorktreePathAbsent: true`), and logs a `source_worktree_recovered` event without altering `status`, `acceptedCandidate`, `evidence`, or `deliveryReceipt`. When the recorded path exists but the QA-accepted fix was committed in another owner's worktree, the same call rebinds `metadata.worktreePath` to the validated evidence worktree, keeps the previous path in `sourceWorktreeRecovery.originalWorktreePath` (`state: "rebound"`), and logs `source_worktree_rebound`. It refuses while the recorded worktree still holds the accepted commit and branch. Passing `allowStandaloneClone: true` on a rebind allows rebinding a stale path to a verified standalone clone of the workspace repository (verifying standalone `.git`, shared commit-root/shallow-boundary identity, and full commit/tree match); missing-path recovery still refuses standalone clones.

### Work conservation when every agent appears occupied

An active claim alone does not prove current work. After the configured work-conservation grace, unfinished work with no verified progress records a bounded lead notice, including task IDs, owners, progress age, routing blockers and pending completions. A positively busy worker or fresh task-linked evidence suppresses this fallback; heartbeats, check-ins and unchanged-status bookkeeping do not refresh its progress clock. Unknown terminal evidence stays unknown and authorizes no reassignment.

On each supervision wake, the lead reads pending decisions and completion requests, reconciles completed or stale claims through supported transitions, and releases the next executable work. Explicit pauses remain in force. Known operator waits receive a deduped actionable reminder rather than repeated wake insertion. The existing safe lead delivery, pending acknowledgement and deferred retry gates still protect busy panes and operator drafts.

### Development test resource protection

Ordinary `npm test`, `npm run test:focused`, the operator-holds lane and `npm run test:pure` participate in one shared host campaign by default. The existing wrapper samples resources, refuses nested campaigns and records verified closure; direct Node commands and descendants that leave its process group are outside its coverage. See [test resource policy](QA_STRATEGY.md#host-wide-test-campaigns-and-resource-supervision) for limits, CI reserve settings and the separately enabled real-wrapper fixtures. Sampling is not an OS hard memory limit.

### Complete check-in event pages

A check-in retains its complete service-bounded page of up to 100 workspace events before returning or remembering the event cursor. Large pages use the existing file-reference response; read the cached page before explicit continuation or acknowledgement. Compact inbox bodies may still be clipped and require full-detail recovery. The independent message frontier, full-baseline/head semantics and explicit acknowledgement rules are unchanged; a receipt or cached path alone does not mean its contents were read.

### Held claims and independent dispatch

A claim on a task explicitly marked `releaseExecution: hold` keeps its owner and evidence but does not alone reserve that agent against independent eligible work. Dispatch still checks current terminal activity, identity, roles, separation of duties, pauses and release eligibility; a normal active claim or mixed held/running claims remain occupied. The held task stays held. Unfinished held and review work still counts for recoverable work and context retention, so dispatch availability does not authorize clear or a lower-threshold compact.

### Bounded lifecycle instruction retrieval

For bounded composer signals without a cycle UUID (`codorq-compact: context at NN%` or `codorq-compact: checkpoint`, and the corresponding clear signals), use `channel_read` with your workspace and exact own agent topic `workspace/${workspaceId}/agent/${agentId}`. Read the full `context_lifecycle_instruction` message and metadata; require matching recipient, runtime session, binding, action and full cycle UUID. The runtime persists this handoff in channel history before emitting the bounded signal; an internal `messages` session read through `get_context` is a separate store, not channel history. Missing, stale, foreign or ambiguous instructions mean stop and report; never guess a cycle or call lead lifecycle mutators. Use the exact full cycle/action in `capture_checkpoint` and require written/ready. Retrieval does not grant reset authority. Ordinary full directives require no lookup; negotiated `@selector` signals keep their existing protocol.

### Lead capability routing reference

Match `task.complexity` to the assigned agent's capability tier:

- Tier 1 (claude-haiku-4-5, gemini flash-lite): trivial subtasks, summaries, mechanical formatting
- Tier 2 (gpt-5.4-mini): lightweight coding, simple searches, fast retrieval
- Tier 3 (claude-haiku-5-5 provisional bounded lane, gemini-2.5-flash): scoped implementation and standard tasks (also the unknown-model fallback)
- Tier 4 (claude-sonnet-5-5, gpt-6-luna): calibrated everyday coding and efficient work
- Tier 5 (gpt-6.1-terra, gpt-6-sol): strong implementation and agentic execution, with effort recorded separately
- Tier 6 (claude-opus-5-5, gpt-6.2-sol, gpt-6.2-astra, gpt-6.1-sol, gpt-6-astra). Astra and Fable are reserved for complexity-5 work or explicit lead/operator selection. The same fence applies to Antigravity Gemini 4 Neon and Carbon, Orchestrator (Neon), Orchestrator (Carbon), and Orchestrator without a named planner. Gemini 4 Hydrogen and Argon are tier 6 defaults for routine routing. See the [Antigravity model catalog](../research/MODEL_CATALOG_2026-11-21.md) for other picker tiers and plan differences.

The matrix is operator-managed via Admin UI → Agent Capabilities. Tiers are local calibration; existing capability-floor and actor guards still apply. See the [dated catalog evidence](../research/MODEL_CATALOG_2026-11-14.md) before interpreting benchmark, effort or API-price differences. Preserve operator overrides and retired entries; a model menu is not a benchmark ranking.

**Downward fence:** the runtime automatically hides low-complexity tasks from high-tier agents in `readyForMyRoles` when a cheaper idle agent exists and `agentTier - taskComplexity >= fenceDelta` (default 2). Direct-assignment tasks bypass the fence intentionally. `workspace_consistency_check` returns `rebalanceRecommendations` — `in_progress` tasks whose assignee is over-allocated, with cheaper active agents listed. Review these each sweep and reassign where it makes sense.

### Lead stale-work classification

`workspace_my_work.leadView.staleInProgress` carries a `classification` per entry:

- `active_working` — task-linked evidence inside the window or already-observed visible work; it should have been filtered out upstream, so treat its presence as a tooling defect.
- `silent_in_progress` — progress unknown or evidence older than the freshness window. Inspect and request task-linked evidence before deciding it stalled.
- `alive_no_task_evidence` — terminal live but no task-linked evidence at all. Ask before reclaiming; the agent may be working elsewhere.
- `stalled` — no live binding, current no-visible-work observation or ended agent status, and overdue task evidence for at least 10 minutes or the configured freshness window, whichever is longer. Inspect current work and ownership before reassigning or cancelling; missing observations/bindings alone do not establish a stall.

`lastActivityAt` and `lastActivitySource` (e.g. `task_update`, `task_activity_ping`, `review_finding_create`) tell you which signal was last heard — use them to choose between nudge, reassign, and cancel.

### Refreshing a ready Codex compact checkpoint

A fresh structured `capture_checkpoint` naming the same own automatic Codex compact cycle and action can refresh its `ready` checkpoint proof before any command claim. The runtime binds the exact newly written record; this does not acknowledge a different cycle or retry a delivered or uncertain command. An unrelated continuity write carries no reset authority. If its receipt reports `checkpoint_refresh_required`, or own `workspace_my_work` / `agent_checkpoint_get` continuation includes `checkpointRefreshRequired`, write a fresh own checkpoint with that exact cycle/action and require `written` / `ready`. Missing, foreign, replaced, expired or completed authority still refuses. Current policy, session/binding, usage freshness, threshold, busy/input and native permission gates remain independent; a ready receipt never proves compact occurred.
