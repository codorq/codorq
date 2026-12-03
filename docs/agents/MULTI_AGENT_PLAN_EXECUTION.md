# Multi-Agent Plan Execution

Managed fresh and resumed agent launches preserve the launcher process's explicit nonsecret `CODORQ_PG_SSL` setting without loading shell rc files. Configure the supported launcher/service environment or operator launch profile first; existing clients need an authorized same-conversation relaunch and normal identity check-in, not a new registration or only a tmux environment update. See [agent launch TLS settings](../user/CONFIGURATION.md#agent-launch-tls-settings).

<!-- unexpected-agent-loss -->
Before a lead declares the execution queue exhausted, dispose of unresolved unexpected capacity-loss incidents in the lead fleet view. Runtime detection runs on the existing scheduler tick independently of task backlog and worker wake cooldown; it does not grant identity takeover, new registration, held recovery execution or task claim authority. Preserve per-generation recovery refusals and distinguish notice requests from observed delivery, consumption, action and restored dispatchability.

Every actual entry into ready, including blocked recovery, rechecks release intent; unchanged ready claims retain their existing guards. New tasks still start only as draft or ready. A lead sweep runs on every ordinary lead turn (including substantive questions or status requests), `c`, and wake, starting with inbound messages and a fresh queue after compact; check the live fleet, reconcile active-release runway against Backlog, replenish a useful batch of distinct executable role-ready work from the approved active plan (counting multi-role capacity once, letting the runtime pick/wake by default with per-agent assignment only as an exception) while keeping independent approved work moving past separate CI, deployment or operator holds, verify pickup or record the specific refusal (or owner, real blocker and verified next action) alongside the normal reply, and preserve explicit stop/pause, checkpoint, SoD, release and operator gates without busywork or duplicate notices. Advance one accepted Git candidate at a time and identify the next waiting candidate without waiting for all development or QA to finish. The bounded integration projection shows exact acceptance, designated ownership, next gate and semantic progress age; the existing lane and delivery guards retain authority. Release containment, informational related references and hard dependencies remain distinct: declare the intended scope and correct a mismatched parent rather than silently moving Backlog/future work into the active release.
## Manual capture-to-reuse memory loop

The opt-in `memory_loop` protocol separates capture, independent review, strict apply/index, scoped lexical/vector/hybrid retrieval and explicit task use; see [the action contract and unexecuted product-corpus recipe](../memory/MEMORY_LOOP.md) for role, configuration, failure and real-provider acceptance gates.


Plan diagnostic collection as implementation work in `ready` for a dev or specialist, followed by independent review and QA. Reuse a reviewed `ready_for_qa` candidate task for candidate verification. QA-only `ready` work is excluded from assignment and final worker delivery; roles do not bypass workflow stages.

Independent review and QA remain the automatic default. A verified operator or the active workspace lead may deliberately authorize one named agent for the current queued stage and exact candidate, using `metadata.routing.sodException`. Routine assignment does not authorize a conflict. Agents execute a valid recorded exception without re-deciding that authorization; claims still enforce identity, role, capability, holds, state and evidence. The runtime labels the result as using an exception, not independent verification. See [the tool contract](../user/TOOLS_REFERENCE.md#explicit-task-stage-sod-exception).

For manual Codorq Codex panes, use `codex --no-daemon`, including the first (`codex --no-daemon resume <conversation-id>` on resume). The shared Codorq runtime is separate. Verify the actual tool-shell ancestry even with this flag: an explicit local launch or an existing-thread resume can still yield a detached executor. A hook-registered identity with `unbound_caller` needs serving in-pane proof/adopt, never a second registration. A helper pane miss is not a mint refusal; follow [the exact own-pane recovery procedure](../user/TOOLS_REFERENCE.md#codex-hook-registration-versus-mcp-binding), including scoped native escalation for denied ancestry.

Workspace evidence metrics distinguish an active status claim from observed execution. The UI shares the runtime freshness classifier and workspace evidence window (90 seconds by default); review and QA use the claim's current-stage transition, so an earlier-stage ping does not prove current work. No execution record is unobserved. Progress counts non-cancelled, non-summary executable leaves; `done` is recorded completion, `tested` awaits integration, and delivery-proven counts require a complete accepted-candidate-bound recorded receipt. Every snapshot shows its observation time. Historical statuses are never rewritten by metrics. Seven-day cycle and first-pass samples use status-transition event time and current scope membership, excluding missing lifecycle origins; context pressure is not consumption and token consumption, cost and utilization remain unavailable.

A genuine current-round QA PASS can move Git work to `tested` even when the historical implementer is paused or its family is disabled in the workspace. Completion preserves source, reviewer and QA attribution. An explicit eligible delivery assignee or assignment clear takes precedence; otherwise an eligible live integration owner or implementer receives delivery work. If neither is eligible, delivery remains unassigned for lead routing. Disabled families still receive no new claims or automated wakes.

Repeated sweeps route each blocking finding generation once. An eligible implementer keeps an active correction claim; an exact-commit correction handoff stays available for independent review. New or reopened blockers and candidate changes require fresh correction routing. Open blocking findings still prevent QA advancement and completion, and reviewer/QA separation of duties and workspace holds still apply.

Replacement identities inherit review/QA conflicts from explicit runtime recovery records, including multiple hops. Pane reuse, duplicate cleanup, labels and legacy JSON hints do not establish lineage. An authorized explicit rotate with a verified successor records continuity; ambiguous legacy records require operator verification before recording recovery. Finding verification remains independent during correction; implementers may append correction evidence without resolving findings. Result authors must be active; transport-dead authors first recover their transport. Keep original source actors in evidence. Missing, cross-workspace or cyclic lineage fails closed; rotation never grants lead authority.

Context lifecycle: A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred below the configurable waiting-task compact threshold (`waitingCompactPct`, default 80%, Claude 50%); at or above it, compact is requested even below `softPct`, subject to the other policy gates. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset.

This playbook defines the recommended Codorq v2 execution model for one lead and multiple supporting participants.

Use it for:
- feature delivery
- PR review
- coordinated debugging
- multi-repo changes
- docs or ops work that still needs tracking and QA


Automated worker wakes require currently executable owned or claimable work. The runtime rechecks the semantic task queue before terminal delivery; role broadcasts require owned work, and a completed handoff wakes its actor only for another executable task. Empty or human-waiting queues remain silent, with `no_executable_worker_work` recorded for a refused delivery. Heartbeats maintain liveness without starting a turn. Direct agent/operator instructions, lead coordination, and checkpoint recovery use separate delivery paths. An explicitly addressed direct-channel follow-up to an agent that owns an active task (`in_progress`, `review_in_progress`, `qa_in_progress`) can wake that same live idle owner without changing its claim, or wait while its pane is busy and be delivered once when it is idle; the wait is cancelled when the agent's session or binding changes, the task ends or moves to another owner, or the agent checks in. The wake never acknowledges the message: it stays in the check-in inbox until the recipient acknowledges the page it read. Watchdog recovery requires a currently owned active task that is not waiting for a human decision.

Lead attention posted while the lead is working remains pending for terminal delivery. Routine lead wakes use one durable slot per exact runtime session across MCP requests, channel attention, scheduler retries and restarts. Busy ticks coalesce the latest state instead of queuing prompts; unread tasks and completion milestones remain durable. A verified `workspace_my_work` check-in acknowledges a submitted routine wake. Newer genuine bound work in the same current lead session can instead mark an older pending or reserved slot `superseded`, rotating its delivery token while retaining the latest attention and normal cooldown. Supersession does not acknowledge unread message bodies; read the addressed channels at a safe boundary. Session heartbeats, scheduler keepalive, inbox hints, timeouts and arbitrary actor IDs cannot supersede a slot. Newer delivery generations and busy panes, partial input, operator drafts and native decisions remain protected. Routine delivery keeps the configured cooldown, normally at least 120 seconds. Unacknowledged lead completions and addressed notices remain eligible for a reminder after cooldown even when the work queue is unchanged. Explicit operator directives and context recovery retain their existing authority and safeguards. Recent bound non-lifecycle MCP calls and actual pane/turn activity defer injection; operator input and workspace pause still prevent delivery. The idle report exposes a bounded diagnostic of the exact current lead-session cadence slot; scope, session or read uncertainty is shown as unknown, and the snapshot is not evidence of terminal delivery, acknowledgement or crash-safe capture.

During long work, inspect `task_activity_ping.channelAttention.readRequired` at the next safe boundary and before another long tool group. Read and drain `workspace_my_work.inbox` and use `channel_read` for full instructions; `channelAttention` is only a sample. Checkpoint source preparation before following a genuinely higher-priority authorized instruction. Running admitted tests or process groups must honor their stop/completion/closure contract before switching. Priority grants no execution permission, identity replacement, busy-pane input, modal bypass or draft overwrite. The hint is bounded, read-only and may repeat: it neither marks messages read nor advances cursors or consumes wake slots. The ordinary heartbeat retains its existing activity semantics.

Before routine terminal delivery, pending-slot persistence precedes renewed recipient, claim, hold, process and composer checks. A proven refusal before any paste or key attempt returns only its own token to attention; an uncertain terminal write stays pending unless a verified recipient check-in acknowledges it or newer genuine current-session work supersedes its generation. After the final awaited hold read, routine delivery evaluates the caller claim together with the current pending token and state before synchronous native process/composer inspection and write. Protected approval delivery retains its caller-claim-before-hold ordering.

## Participants

Agent shutdown and task recovery are separate: an intentional exit closes the lifetime and releases its binding; outstanding assignments return to their stage queue for lead routing. A closed agent is not a connection-lost alarm. Unknown historical endings need recovery attention only with real outstanding assignments or lead ownership.

Each physical pane has one canonical active participant. Managed Codex launchers inject identity before exec; manual sessions recover the pane from process ancestry when environment variables are absent. Follow [session startup](../user/TOOLS_REFERENCE.md#session_start) before registering, and retire an existing owner explicitly before replacement.
Codex notify registration uses the session rollout's canonical Sol model and the process-owned pane on the first write, so capability routing and pane ownership are correct at startup. Once live panes are listed, a restored `TMUX_PANE` is overridden by process ancestry whether it points at another live pane or its old id disappeared after renumbering.

See [Codex model observation](../user/CONFIGURATION.md#codex-model-observation) for refreshing capability inputs during a session.

Participant continuity is pane-safe: an expired participant may recreate a missing runtime-session row only for its recorded session in its recorded stable live pane; a same-session `identity_adopt` may move to a new pane only after `identity-proof-mint` proves the old pane absent and the destination unoccupied. A changed session uses the operator-approved takeover workflow. When proof minting returns `identity_continuity_unrecoverable`, create exactly one replacement participant, then have the lead transfer the old participant's durable task ownership. If the expired participant was the missing lead, that same replacement claims lead; do not create a second agent. A failed tmux inspection is not proof of absence: `previous_pane_unverifiable` never permits a replacement; restore reliable inspection before minting a fresh proof.

Claude's fresh SessionStart path passes its single-use proof to the first `workspace_my_work`, which atomically binds the interactive transport to that pane identity. A reconnected client must authenticate with `identity_adopt`; missing hook proof uses a trusted `identity-proof-mint` inside the bound pane, verifying the exact runtime session, live pane and caller ancestry. Public IDs, literal `${TMUX_PANE}` and mismatches cannot authorize a rebind. A missing proof cannot degrade into a read-only "successful" check-in.

For unplanned restart recovery, an existing same-session participant may retain its identity in a new pane when kernel boot evidence or a dead process plus a newer server at the same recorded socket proves the old lifetime ended. Recycled pane numbers alone are neither continuity nor evidence of a live source. The [restart evidence contract](../user/TOOLS_REFERENCE.md#identity_adopt) is rechecked under the identity lock, protects destinations across workspaces, and does not bypass planned-restart leases or transfer lead authority.

A participant with a `transport_dead` binding may recover the same identity with an in-pane proof only in its exact recorded session and stable pane. Adoption restores the binding and rechecks ownership; replaced bindings and dead-binding pane moves are refused. Refresh the durable queue before dispatch resumes. See [identity adoption](../user/TOOLS_REFERENCE.md#identity_adopt).

Supported operational roles:

- Lead
- Developer
- Reviewer
- QA
- Human operator

One participant should be the active lead for a workspace.
That may be an agent or a human.

## Operator-Facing Naming

Multi-agent workflows produce a lot of operator-facing text: lead routing notes, fleet dispatches, handover briefs, review-and-QA traffic, restart announcements. Always name agents by `displayName` / `operatorLabel` / callsign first (e.g. `cl-example-gamma`, `cx-example-alpha`, `ag-example-beta`). Include the raw backend agent id only as a parenthetical diagnostic suffix when it actually helps (routing/session debugging, MCP rebind notes, ambiguous identity recovery). Backend ids still go into MCP call arguments, `actorAgentId`, `assignedAgentId`, durable metadata, and tool parameters. See `AGENT_GUIDELINES.md` § Operator-Facing Naming for the canonical rule.

## Source of Truth

Use this hierarchy:
- Codorq database updated through MCP tools: ground truth
- web UI: human control surface
- channel transport: fast signaling only
- CLI fallback: compatibility/operator recovery wrapper around the same backend
- ad hoc chat: lowest authority

Agents should normally use MCP tools because MCP validates state transitions, persists audit events, and updates tasks, findings, QA results, memory, workflow gates, and channel messages in one typed control plane. Channels are still useful for low-latency attention, presence, hooks, and live UI transport, but agents consume them through `workspace_my_work.channelAttention` and post through MCP-backed tools. The CLI path is sanctioned only when MCP tooling is unavailable after hydration/retry or for operator/admin recovery; it must not bypass durable state or become a second source of truth.

## Planning Phase

Planning lives inside `draft`.

Before large work starts, follow the [Task Initiation Protocol](TASK_INITIATION_PROTOCOL.md).

The lead should turn a large goal into a task tree:
- one summary task for the overall goal
- small child tasks for implementation, review, QA, research, or coordination

Before a task can move to `ready`, it should have:
- a clear objective
- `requiredRoles` or `assignedAgentId`
- acceptance criteria
- a test plan
- clear dependency information when needed

This is not just a guideline.
The backend rejects `draft -> ready` when the execution contract is incomplete.

## Summary Containers and Executable Children

A summary is a coordination container maintained by the lead. It holds the overall plan,
workflow gate and living brief; it is not an implementation, review or QA assignment for a
worker. A lead may own the summary for coordination. All executable work, including final
synthesis when it needs a separate assignee, belongs on scoped child leaves with the normal
stage, role, evidence and completion contract.

For example, "ADR 0001 review" is the summary; "Review B: integration and maintainability"
and "Consolidate accepted review findings" are executable children. The word "summary" in a
title is not a type declaration: inspect the actual hierarchy, summary flags and workflow.

Create an ordinary leaf with both links in the initial call:

```json
{
  "metadata": {
    "parentTaskId": "<summary task id>",
    "summaryTaskId": "<summary task id>",
    "requiredRoles": ["reviewer"],
    "acceptanceCriteria": ["Check the named review scope and record findings."],
    "testPlan": ["Verify every cited reference against the exact candidate."]
  }
}
```

This is a metadata fragment, not a complete `task_create` call. Do not add
`isSummaryTask`, `summaryTask` or an own workflow to this ordinary leaf. Creating a standalone
task first can seed an independent planning workflow; a later parent link must not be assumed
to remove that workflow. Read back the created task before dispatching. Start/recover and
release the actual parent workflow using the applicable operator approval; then release the
child to its correct stage. Parent release does not turn the summary into a worker task.
Containment is not an execution dependency: do not make a child depend on its summary's
completion.

When a summary was mistaken for worker work, preserve the existing task id, findings, QA,
evidence and dependencies. Use supported in-place correction only when allowed and read it
back. If an existing workflow or hierarchy guard refuses, record the exact blocker and route
supported recovery to the lead. Do not strip workflow metadata, auto-approve a new parent, or
clone/cancel the task to evade the refusal. A deliberate restructuring must explain why it is
needed and retain traceability to the original records.

## Standard Execution Flow (Task Mode)

**Task Mode** is the default for structured delivery, review, and analysis work. It uses the full task graph and status machine.

**Parallel Implementation:**
- Codorq defaults to one worktree per active implementation agent to reduce conflicts.
- The shared main worktree is the operator or lead view unless explicitly overridden.
- Read-only review or QA work may share or use a separate worktree as needed.
- OpenCode participants default to the native OpenCode TUI plus Codorq MCP; they are operator-started and check in explicitly, without automated wake or turn driving. Their OpenCode conversation id remains separate from the Codorq agent and runtime-session identities used for routing. Under the optional experimental linear adapter (`openCodeMode: "linear"`), a timed-out/failed turn is a visible non-dispatchable transport state, duplicate generic wakes coalesce, and a queued specific instruction can recover the same OpenCode session.

Recommended status flow:
- `draft`
- `ready`
- `in_progress`
- `blocked`
- `ready_for_review`
- `changes_required`
- `ready_for_qa`
- `qa_failed`
- `done`
- `cancelled`

**`done` is not delivery completion.** A QA-passed candidate still needs promotion: the integration owner integrates all compatible accepted candidates as one batch, serially on the lane in a clean dedicated integration worktree — never the operator's shared/dirty checkout — keeping each task's commits and provenance, validates the combined result once (focused checks plus `npm run typecheck`), then fast-forwards or commits canonical main, pushes once and observes one hosted CI. The next task begins only from that resulting verified main commit; serial does not mean one CI per leaf.

Plan the workspace repository, target ref, ordered delivery receipts and genuine task dependencies before QA. Independent tasks may prepare in parallel; sharing a target branch only serializes writes. The developer prepares local integration commits and checks, then follows the workspace's configured authorizations for any remote push. The lead verifies receipts and closes `tested` work after all selected gates pass.

## Lightweight Execution Flow (Channel Mode)

**Channel Mode** is an explicit, switchable mode for coordinating small, low-risk work entirely through channel messages, bypassing the formal task graph and status transitions.

**Mode Scope & Rules:**
- **Explicit Switch:** Channel mode must be explicitly selected during workspace/summary-task creation. It is never the default or an implicit fallback.
- **Allowed Use Cases:** Quick Q&A, minor ad-hoc scripts, trivial configuration tweaks, or single-agent scratchpad work.
- **Forbidden Use Cases:** Feature delivery, multi-file refactors, anything requiring structured PR review or formal QA sign-off.
- **Agent Behavior:** Agents in channel mode read instructions from `channelAttention`, post progress notes via `channel_post`, and mark completion with a final channel message. They do not update task statuses.
- **Escalation Rule:** If channel-mode work expands beyond a single focused session or requires cross-agent review, the Lead or Operator MUST explicitly exit channel mode by creating a formal task graph and transitioning the work into Task Mode.
- **Visibility:** The active mode (`executionMode: 'channel' | 'task'`) is persisted in the summary task metadata and visible in the Admin and Workspaces UI.

## TDD and Test Planning
- `draft -> ready | cancelled`
- `ready -> in_progress | blocked | cancelled`
- `in_progress -> blocked | ready_for_review | cancelled`
- `blocked -> ready | cancelled | tested` (`tested` only as the QA addendum of a candidate held straight from `qa_failed`)
- `ready_for_review -> review_in_progress | cancelled`
- `review_in_progress -> changes_required | ready_for_qa | cancelled`
- `changes_required -> in_progress | blocked | cancelled`
- `ready_for_qa -> qa_in_progress | cancelled`
- `qa_in_progress -> qa_failed | tested | done | cancelled` (`done` only for non-Git work with an accepted same-task result)
- `tested -> done | in_progress | cancelled` (`done` by the lead after serial integration and delivery gates)
- `qa_failed -> in_progress | blocked | cancelled | tested` (`tested` only as a same-candidate QA addendum)

Recommended ownership by transition:
- Lead or human lead: `draft -> ready`
- Implementer: `ready -> in_progress -> ready_for_review`
- Reviewer or lead: `ready_for_review -> review_in_progress -> changes_required | ready_for_qa`
- QA or lead: `ready_for_qa -> qa_in_progress -> qa_failed | tested` for Git work; `done` only for explicit non-Git completion with an accepted same-task result
- Lead: `tested -> done` after serial integration and the selected delivery gates

The `Workspaces` board enforces this model visually and the backend enforces it durably.
Use drag-and-drop for valid board movement, but do not rely on the board alone as the explanation of why a task changed.
Status movement should still reflect real progress and real evidence.

Git review approval requires a full `evidence.commit` object ID and a valid `evidence.branch`. A valid move to `ready_for_qa` automatically snapshots that candidate as runtime-owned `reviewedCandidate`; callers must not write it. Partial evidence reports preserve omitted identity fields, while other evidence fields retain replacement semantics. Changing a review candidate requires implementation followed by independent review and QA. Missing or incomplete Git QA approval snapshots cannot be repaired by QA-side backfill; use that same workflow cycle. Such QA work is not dispatched; the lead may still hold it with a status- and metadata-free `releaseExecution: hold` write. The runtime alone writes both `reviewedCandidate` and `acceptedCandidate`.
Active statuses are not reservations: `in_progress`, `review_in_progress`, and `qa_in_progress` mean the owner is executing that implementation, review, or QA in the same turn.

## TDD and Test Planning

Codorq should encourage test-first thinking, but not by forcing one unrealistic workflow on every task.

Recommended split:
- Lead defines the expected test plan
- Developer writes implementation-near tests
- QA validates scenario, regression, and acceptance checks
- Reviewer ensures testing gaps are called out as findings when needed

## Lead Operating Loop

After a crash, tmux-resurrect, or fleet restart, complete the canonical
[post-crash roster and task-assignment recovery sweep](../user/TMUX_OPERATOR_CHEATSHEET.md#recover-after-a-machine-crash-or-tmux-restore)
before entering this loop. Restored terminals are execution surfaces, not proof that
their Codorq identities, lead claim, or task assignments are valid.

The lead should repeatedly:
1. refresh workspace context and check `leadView.activeDeliveries[]` first
2. inspect open `draft`, `blocked`, review, and QA items
3. unblock or split work as needed
4. release the next executable tasks — critical-path children first, then `parallelizableNow`
5. inspect findings and QA failures
6. decide whether to continue, return for fixes, or mark complete

### Delivery Phases in the Workflow Gate

MCP start, approval and release require a verified transport belonging to the current workspace lead. Unbound, replaced, nonlead and cross-workspace callers cannot acquire this authority through actor fields. These tools update workflow metadata only, retaining unrelated protected values and overrides authorized by a previous lead. Actual protected task changes retain their existing authorization checks.

Delivery summary tasks extend the planning → approval → execution gate with `metadata.delivery`:
- `phases[]` carry the plan structure through the gate: planning produces the phase list with `childTaskIds`, approval freezes it, and execution release activates the first phase (`status: 'active'`). Later phases move `pending → active → released → done` as the delivery progresses.
- `operatorNotes[]` accumulate operator and lead guidance across the gate — append-only, so direction given during planning survives into execution.
- `healthSnapshot.criticalPath` tells the lead which child chain gates the delivery; routing decisions during execution should keep the critical path staffed before parallel work.
- **Dependency-Criticality & Unblock-Impact Pull Order**: Among already-eligible runnable tasks (after operator holds, release/admission gates, role/family eligibility, and separation of duties), pull queues and idle-wake dispatch rank by: (1) operator priority (`P0`..`P4`), (2) active milestone/summary membership (`taskBelongsToActiveSummary`), (3) documented manual critical-path override (`metadata.criticalPath` / `routing.criticalPath`), (4) computed dependency criticality presence (`criticalPath`: manual override, sole open blocker, downstream chain depth, or direct open in-scope dependents), (5) immediate unblock impact (`soleBlockerCount`: tasks that are the sole remaining open blocker for in-scope downstream work rank ahead of tasks whose dependents remain blocked by others), (6) estimate-confidence scalar duration ranking (`durationRank`: Tier 2 complete time-based estimates descending by critical-path duration then ascending by slack; Tier 1 complete points-based estimates descending by points then ascending by slack; Tier 0 unknown or cross-scope boundary duration; this globally consistent scalar tuple guarantees mathematical transitivity across all milestone scopes), (7) remaining open chain depth (`downstreamDepth` in edges), (8) direct open in-scope dependent count (`directDependentCount`), (9) stage bottleneck status (`ready_for_review` / `ready_for_qa`), (10) for agent queue ranking, capability fit score (`computeTaskFitScore`) as a tie-breaker, (11) task age (`updatedAt`), and (12) deterministic ID tie-break. Completed (`done`), `cancelled`, satisfied (`isDependencySatisfied`), missing, and out-of-scope dependency edges do not inflate active-milestone rank, and cycles are broken deterministically via Tarjan SCC condensation without hanging. Note on starvation: age is strictly an equal-tier tie-breaker and does not guarantee bounded wait time for low-criticality leaf tasks under continuous arrivals of higher-priority or critical-path work; operators or leads can promote leaf work explicitly via `priority` or `metadata.criticalPath: true`.

## Capability-Aware Task Distribution

Lowering `complexity` on P0 or `security` tasks, or removing their last P0/security marker, requires a verified workspace lead/operator MCP session or the local operator UI. Claimed `actorAgentId`, `agent: "human"`, pins and unverified CLI writes grant no authority. Ordinary edits remain available; authorized reductions are recorded in task events.

The runtime automatically steers low-complexity tasks toward cheaper-tier agents when a lower-tier idle agent is registered in the workspace.

**Downward fence**: when a high-tier agent (e.g. opus, tier 5) calls `workspace_bootstrap` or `workspace_my_work`, any `ready` task with complexity C is hidden from that agent's `readyForMyRoles` list if:
- `agentTier - C >= fenceDelta` (default: 2), AND
- at least one lower-tier idle agent with a matching role exists in the workspace.

The fence is bypassed when a task has `metadata.routing.assignedAgentId` or `metadata.assignedAgentId` pointing directly to the calling agent.

**No starvation**: if no cheaper agent exists, the high-tier agent always sees the task regardless of delta.

`codex:gpt-5.3-codex-spark` is seeded as tier 1, comparable to Gemini Flash Lite. Prefer it for docs, audits, link checks, mechanical role plumbing, simple tests, and bounded static artifacts; avoid lead, critical review, QA gatekeeping, architecture decisions, and high-risk UI implementation unless later evidence supports a tier change.

**Consistency checks**: `workspace_consistency_check` returns `rebalanceRecommendations` — a list of `in_progress` tasks where the assigned agent's tier exceeds the task complexity by at least `fenceDelta`. Each entry includes the task, the assigned agent's tier, and a list of active lower-tier agents who could handle the work. The lead should act on these by reassigning.

**Configuration**: set `CODORQ_CAPABILITY_DOWNWARD_FENCE_DELTA` to control the threshold. Set to 99 to disable the fence entirely.

## PR Review Workflow

PR review should usually be modeled as structured review work, not as one vague note.

Recommended pattern:
- parent task: `Review PR #123`
- child tasks:
  - backend review
  - frontend review
  - security review
  - QA review
  - synthesis

Each reviewer should produce structured findings.
The synthesis step should:
- list findings by severity
- identify blockers vs non-blockers
- confirm residual risk when no findings exist

## Non-Development Work

Codorq tasks are not limited to implementation.
Use task metadata `kind` values such as:
- `development`
- `review`
- `qa`
- `research`
- `ops`
- `doc`
- `coordination`

This lets the same runtime track:
- architecture investigations
- infra changes
- documentation rewrites
- release coordination
- migration plans

## Human Intervention

Humans should intervene when:
- lead assignment is wrong
- priorities change
- a task must be created or reassigned quickly
- a review judgment needs override
- QA failure requires a business decision

The UI is the preferred place for this.

For operator-centric UI behavior, board usage, and workflow troubleshooting, see the [User Manual](../user/USER_MANUAL.md).

## Review Findings Protocol

A good finding should include:
- severity
- category
- title
- detail
- file path and line when known
- proposed fix when possible
- status lifecycle: `open`, `accepted`, `rejected`, `fixed`

## Completion Destination In The Plan

Record the final destination before releasing implementation. `non_git` means the accepted local or non-repository result closes after independent current-round QA PASS and a valid same-task result reference. `git` means QA routes the task to `tested`, then the assigned developer prepares local integration and the lead verifies the selected delivery gates. Decide by destination, not by whether the artifact is code, docs, research, or generated output. Local-only Git integration can omit delivery gates while retaining target-branch verification. Use the task completion policy in the operator UI and see [Task completion and delivery](../user/TASK_COMPLETION_AND_DELIVERY.md); do not invent a status or allow agents to self-select a non-Git bypass.

## QA Result Protocol

A QA result should include:
- task title plus task id (for example `Review docs wording for consistency` (`12345678-90ab-cdef-...`); use `<summary task title> > <task title> (<taskId>)` when a summary title exists
- agent identity: lead with `displayName` / callsign (e.g. `ag-example-beta`); the backend agent id is recorded by Codorq automatically and may be appended in parentheses for diagnostics
- pass/fail outcome
- executed checks
- failing checks when applicable
- notes when needed

Do not mark a task `done` if QA evidence does not justify it.

## Memory and Lessons

The lead should ensure that important outcomes are preserved.

Capture:
- decisions into `memory_flush` or `memory_upsert`
- reusable lessons into `save_lesson`
- handovers and milestones into `memory_post_status`

## Failure Mode

If channel behavior is flaky or agents are not reacting correctly:
- continue using Codorq durable state
- assign work manually
- require task state and findings/QA evidence to be updated anyway
- do not block progress on transport issues alone

## Context reset receipts

The verified `workspace_my_work` check-in delivers `continuation` before queue instructions: the complete latest own-agent checkpoint, or an explicit `cachedPath` for a large record. Read it completely before resuming or claiming work. Use the transport-bound `agent_checkpoint_get` fallback if the file expired; `expectedCheckpointId` reports when a newer record superseded it. Memory digest line references and bounded hook summaries do not count as restoration. Reconcile stale, prior-session or superseded continuation with current durable tasks; it never binds identity or grants claim authority. An absent checkpoint is explicit and does not require a new checkpoint or operator attendance.

Verified reset events reconcile matching context lifecycle cycles automatically. Native compact records are read from a bounded 32 MiB source tail, and Codex collector diagnostics retain the sanitized reset outcome independently of measured usage. Compact requires an explicit client transcript/rollout boundary with a fresh event timestamp; clear requires the installed SessionStart hook, session rotation and the same client process lifetime. Low usage, slash delivery and pane coordinates alone do not prove a reset. Missing or mismatched evidence leaves the cycle for operator/lead disposition. When a Codex rollout uses a different native ID from the canonical runtime session, reconciliation additionally requires the current bound provider process to own exactly one rollout under the supported Codex sessions root. A Node launcher may resolve only its single direct Codex child. Bounded read-only process/open-file probes and process, source and binding rechecks must succeed; unavailable or ambiguous evidence reports `reset_source_unverified`. Notifier IDs, filenames and retained native aliases alone cannot authorize this mapping. The canonical lifecycle scope and explicit event ordering remain unchanged, including after uncertain command submission; session metadata is not rotated. See [context lifecycle policy](../user/CONFIGURATION.md#context-lifecycle-policy-workspacemetadatacontextpolicy) for native autocompaction limits and recovery.

Codex participants starting or resuming in a bound pane use the verified serving `codex-bootstrap` CLI and its first `workspace_my_work` proof before claiming work. For recovery CLI selection, same-own-pane permission escalation and installed-skill refresh, see [Recovery CLI discovery and ancestry refusals](../user/TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals). Identity guards still apply. Fresh process-owned Codex panes use bootstrap `--roles` and its prepared `agent_register` on the original transport, requiring verified `boundPane` before check-in. Recorded conversations and pane owners stay on proof recovery.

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

Fleet names may come from the installation’s configured ordered pool. Keep task assignments and separation-of-duties evidence keyed by stable backend agent IDs; display names are operator labels and may coexist with legacy Greek names. A pool change neither reassigns existing work nor renames resumed agents. See [the naming configuration](../user/CONFIGURATION.md#automatic-agent-names).

### Optional WezTerm workspace window titles

Native window titles require the opt-in formatter in the [WezTerm setup guide](../user/WEZTERM_WINDOW_TITLES.md). Agent pane labels and workspace tab labels remain separate. The read-only `scripts/wezterm-title-setup.mjs` helper prints a configuration recipe; it does not activate it or edit user files. Preserve the first existing `format-window-title` handler by composing `format(tab)` into it. Validate native title bars and Window menus separately from source/build checks.


## Family onboarding deployment gate

Fresh `agent_register` returns a runtime session and authenticates its original MCP transport. Missing pane evidence remains `needs_rebind`: run `node <serving-runtime>/dist/index.js terminal-evidence` in the client tool shell, then `session_start` on that same transport with the returned runtime `sessionId` and process-owned `primaryPaneId`. This read-only CLI ignores inherited pane hints and never uses the focused pane. A shared tool process outside the pane is refused. Reconnected identities require an in-pane single-use proof; public IDs, stale session errors and empty queues never authorize a replacement registration.

`npm run check:onboarding` verifies deterministic startup, explicit roles/model, binding, authenticated check-in, warm resume and negative ownership cases for Codex, Claude, Antigravity and OpenCode. It does not verify installed clients. After building the exact candidate, `CODORQ_ONBOARDING_REPORT=/absolute/report.json npm run check:deployment` additionally requires the installed-client report described in [Preflight Smoke Matrix](../user/PREFLIGHT_SMOKE_MATRIX.md). Recipient packaging runs this gate even with `--skip-build`. Missing, failed or unavailable clients remain explicit deployment gates; no all-family PASS is inferred from fixture or frontend checks. Human/system identities are non-client administrative families.

Antigravity native hooks resolve the project from documented `workspacePaths` consistent with the process-proven agy client's cwd, or from that client's cwd when workspace paths are absent. The hook's config-directory cwd and shell `PWD` do not select a workspace. Conflicting, ambiguous or unreadable process/project evidence refuses startup before registration; the path must resolve to an existing Codorq workspace. Numeric `invocationNum: 0` remains the only startup-context path. Later invocations retain native conversation continuity and the existing pane owner. Sanitized `antigravity_native_hook` receipts in the capture log (and hook stderr) record owner/project resolution, child stages, exit/timeout and emitted context/proof flags, using hashes for scope and omitting payload, proof tokens and raw child output. A new conversation in the same agy client and pane that the pane's previous conversation recorded registers as a rotation, like a Claude `/clear`: `agent-register` names the pane and keeps the identity only after proving the pane still runs the incumbent session's process. A restarted client is not a rotation. A failed presence stage records a fixed `reason` in its receipt stage (for example `registration_refused_live_identity`, `provider_process_unverified` or `unclassified`), never child text, and the start refusal says a presence failure does not disable Codorq MCP: a connected client keeps using its tools and follows any identity or transport refusal they return. A receipt that emitted context is not an authenticated check-in or installed-client PASS; activation and genuine owner-native invocation 0/1/2 evidence remain separate gates.
## Conversation attachment delivery

For attachment changes, hand off the exact source candidate with capture, storage/API scope, lifecycle and preview evidence. Independent review and distinct QA must verify the complete capture-to-preview path. A supported native transcript shape or an owned fixture alone does not establish live deployment success. Preserve separate citation/display candidates during composition. See [Workspace Conversation](../user/USER_MANUAL.md#workspace-conversation).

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


### Standalone review routing

`ready` with reviewer-only roles is a stage/role mismatch, even after workflow approval
or release. Use the [standalone read-only review path](ROLE_GUIDES.md#standalone-read-only-reviews) to route existing work
through the lead-authorized `ready_for_review` handoff; role changes and direct pins
do not bypass planning, release or separation-of-duties gates.

### Task progress evidence

A short gap in task writes means progress is unknown, not confirmed stalled work.
See [evidence freshness and stall warnings](../user/CONFIGURATION.md#task-progress-evidence-and-stall-warnings) for shared queue/watchdog
classification, task-linked pings and the bounded inspection policy. Passive liveness
is not task progress; no automatic interruption or recovery is authorized.

### Bootstrap setup evidence

Keep the setup author, source/effect reviewer and actual QA actor distinct. Preserve
exact A+B ancestry and failed attempts. Verify the guide bundle contains no PG,
native or CLI worker closure before no-database boot. Admission must separately
name owned HTTP/browser fixtures and any disposable PostgreSQL instance or private
HOME client configuration writes. Retain verified progress and failures, stop on
first execution failure, and report skipped/unrun coverage explicitly. Do not use
shared runtime, live database or existing user client configuration as fixtures.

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

## Task-first lead routing

Publish new work as executable, prioritized tasks with required roles; the runtime selects and wakes eligible agents. Channels supplement existing task coordination rather than replace task creation or ordinary dispatch. Direct assignment requires a recorded constraint. If pickup fails, inspect and resolve the actual gate or routing refusal, then verify the claim. See [lead routing guidance](ROLE_GUIDES.md#task-first-routing). This guidance does not change scheduler settings or bypass holds.

### Refreshing a ready Codex compact checkpoint

A fresh structured `capture_checkpoint` naming the same own automatic Codex compact cycle and action can refresh its `ready` checkpoint proof before any command claim. The runtime binds the exact newly written record; this does not acknowledge a different cycle or retry a delivered or uncertain command. An unrelated continuity write carries no reset authority. If its receipt reports `checkpoint_refresh_required`, or own `workspace_my_work` / `agent_checkpoint_get` continuation includes `checkpointRefreshRequired`, write a fresh own checkpoint with that exact cycle/action and require `written` / `ready`. Missing, foreign, replaced, expired or completed authority still refuses. Current policy, session/binding, usage freshness, threshold, busy/input and native permission gates remain independent; a ready receipt never proves compact occurred.
