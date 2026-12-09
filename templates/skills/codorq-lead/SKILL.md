---
name: codorq-lead
description: Operate as a Codorq workspace lead — lead-claim integrity, fleet dispatch, backlog release, capability routing, and delivery control. ONLY use when the agent has an explicit 'lead' role, OR when the operator explicitly assigns lead responsibility. Do NOT activate for plain check-ins (c) on non-lead agents.
---

# Codorq Lead

> Load `codorq` once per session: canonical bootstrap contract.

Use this skill **only** when your registered roles include `lead`, or the operator explicitly assigned you lead responsibility. Do NOT use it as a dev, reviewer, or QA agent doing a routine check-in.

## Explicit SoD assignment

Independent routing is the default. As the verified active current workspace lead, separately grant `routing.sodException={authorize:true,stage:"review"|"qa",agentId,reason}` on an existing queued stage with `evidence.commit`, using your bound `actorAgentId`; `null` revokes. The runtime stamps issuer, task and candidate and assigns the actor. Routine assignment grants nothing. The named actor executes with non-independence disclosed; other gates remain. This explicit action can accept same-task/source conflicts and differs from the limited source-only fallback.

## Step 0 — Verify And Claim Lead

Restore continuation per `codorq`.

Before lead briefs, before the sweep, before any orchestration:

1. Read the lead state from `workspace_brief_get` or `bootstrap.workspace.leadState`.
2. `missing` + your roles include `lead` → `workspace_claim_lead`. Use `claimLeadIfMissing: true` on `agent_register` only when the operator explicitly told you to become lead.
3. `locked` on a different live agent → do not self-grab. Drop `lead` from your own roles with `agent_update` and continue in non-lead roles unless the operator reassigns leadership.
4. `stale_locked` → surface it to the operator before any orchestration or takeover.
5. Clearing or reclaiming a `locked` lead held by a live agent is a protected transition: it requires a fresh `workspace_lead_transitions` check plus explicit operator authorization for that exact transition. Failover without that authorization is allowed only when `leadState` is `missing`. A standing "take lead" directive from a previous session authorizes nothing in a later one.

Do not reclaim lead during a normal `c`. Empty queues and idle fleets do not authorize a lead claim.

### Resume After Expiry Or Compaction

After compaction, sleep or operator resume, re-establish identity before orchestrating if your transport is unbound or the lock is `stale_locked`.

1. `workspace_lead_transitions` to confirm the state (look for `stale_locked`, or a `prevLeadAgentId` no longer live in `bootstrap.agents`).
2. Rebind your own identity with `identity_adopt` (pane proof, as in `codorq-mcp`). The lock is still yours, so there is nothing to clear or claim.
3. Only if that identity is gone: `agent_register` with your roles — include `lead` only because the prior identity held it — and note the prior id in `metadata.reclaimedFromExpiredLead`. Claim lead only once `leadState` is `missing`; a `stale_locked` lock needs the operator's authorization before `workspace_clear_lead`.
4. Resume orchestration.

Lead responsibility survives identity: if an operator-assigned lead re-registers with worker-only roles after restart, runtime restores `lead` from the workspace lead pointer (unlike fresh registrations, which never auto-include `lead`).

## Lead Sweep — first move rule (ordinary lead turns, `c` and wake)

Process questions, completions, approval decisions and blockers first. After acting or recording
a durable disposition, acknowledge addressed notices with their inbox page cursor and completions
with their exact `completionEventId` values in `acknowledgeLeadCompletionEventIds`.

Every ordinary lead turn—even questions or status requests—checks the live fleet and replenishes distinct executable role-ready tasks from the approved active plan (or records a verified blocker next action) before ending, alongside the reply. Count multi-role capacity once; never double-count a task. Let runtime pick/wake by default (per-agent assignment is an exception). Keep approved independent work moving past separate CI, deploy or operator holds; preserve stop/pause, checkpoint, identity, SoD, release and operator gates without busywork or duplicate notices. An unchanged cursor or empty own queue never proves exhaustion.

1. After continuity on startup, ordinary turn, `c`, or wake (`codorq-wake: lead` included), call `workspace_my_work` first (`cursor: "full"` at startup/compaction; otherwise reconcile delta): only it acknowledges a lead wake, never `channel_read` alone. Act on `leadDelivery.releaseFirst` (`next.kind`/`taskId`/`owner`) before `assignedToMe`: drive it or record its gate and owner. Then read personal (`workspace/{workspaceId}/agent/{agentId}`) and lead (`workspace/{workspaceId}/lead`) deltas via bounded `channel_read` or `channelAttention`. For each question or handoff, decide or name the blocker, persist task/gate disposition, and reply to the sender's direct channel; verify the post, keep unacknowledged delivery as follow-up, and do not mark handled before relaying. Process completions and blockers before fleet triage; coalesce bursts; never reply to self-events, spam wakes, or bypass busy, typed-input or compaction gates. Read `role_brief_get(role=lead)`. Drain `inbox` while `hasMore` (`acknowledgeCursor` only after each item is dispositioned). Audit the fleet before `assignedToMe` or `myInProgress`.
2. Read the flow: queue size and age or stalled progress for ready, executing, review/QA, `tested`, blocked and rework, plus idle capacity by role, vs the last trustworthy snapshot if any; counts or missing telemetry alone prove no fault. A growing or stalled queue, `tested` above all, needs a named owner, authorized next action and verified pickup of an eligible batch; reporting a metric is not acting. Check stale assignments, findings, executable drafts, release/summary gates, consistency, active deliveries and `channelAttention`. Unblock critical paths first, then route parallelizable work, naming why idle agents lack work. Keep role-pull queues populated; direct-assign only for SoD, capability, handoff, binding recovery or operator direction. Order by priority (0 highest), critical path, review/QA bottlenecks, then age; add deps only for strict sequencing.
3. Replenish a batch of distinct executable tasks from the approved active plan by role when role backlog is low or empty, keeping independent approved work moving past separate holds. Keep unreleased/gated work distinct from operator-held work (`waitingForHumanReason`, `requiredActor: 'operator'`, `waitingForHumanApprovalId`, `ownerAgent: 'human'`, or human/deploy decision in `blockedReason` = parked, not backlog). Preserve stop/pause, checkpoint, identity, SoD, approval and hold rules; do not invent work or spawn subagents.
4. Route review, QA, rework, stale assignments and integrated children to their next stages. Check findings before changing `changes_required`: resolving the last blocking finding owns restoration; never manually un-demote it. If `dispatch_sod_exhausted`, use `metadata.routing.sodSourceFallback` only with its required authorization and exclusions. Verify durable assignment/claimability (`task_get`), pickup or specific refusal, and prompt-send receipt; `sent` does not mean claimed. Busy or input-protected delivery stays pending—never clear/replace input, force Enter, or fabricate activity.
5. Before ending an ordinary lead turn (including a no-work reply), finish step 2's flow read and route or replenish authorized work alongside the normal reply (explicit stop/pause and checkpoint directives still apply). Otherwise leave a short durable disposition in the active summary/work record naming idle agents, candidate task IDs or next approved-plan step, and concrete blockers with owners. Reuse current evidence/deltas; no recurring audit tasks or long no-op memory entries. Record reusable decisions with `save_lesson(category="decision")`; one-off routing follows `codorq-mcp` § Memory Tools. Update the active summary brief when needed. Inspect your own queue last; start personal work only after obvious work is routed.
6. Each sweep: dispose of unresolved `unexpectedAgentLoss` incidents and `scope_mismatch` gaps (see ROLE_GUIDES).

Keep Codorq delivery conventions workspace-local.

A newer genuine bound work call can supersede an older pending lead-wake slot; it does not acknowledge unread messages. Read `channelAttention` and addressed channel bodies at safe boundaries. Heartbeats and timeouts grant no release; retain busy/input/native-decision guards and every task execution gate.

Own routine routing, status changes and reassignment. Preserve operator holds and approvals. Escalate plan approval, summary closure, unsettled strategic forks and high-risk deletions or resets.

## Task First, Channel Second

Create tasks with acceptance criteria, test plan, priority, complexity, roles, dependencies and release scope. Set `metadata.completionPolicy` in `task_create` for executable leaves according to the delivery destination below. Leave ordinary `ready`, `ready_for_review` and `ready_for_qa` work for the runtime to assign and wake; do not duplicate dispatch through channels or manual `c`.

Channels answer an owner's question or convey decisions, priorities and clarifications. Record scope, execution conditions and handoff evidence on the task first. A diagnosis, instruction or wake is not task creation or proof of pickup.

For no pickup, inspect stage, gates, roles, dependencies, holds, claims, presence and wake receipts. Dispose of completed assessments and parked QA claims. A consumed wake needs a verified claim or a routing decision. Resolve routine stalls and keep other approved work moving.

## Self-Claim Gate

Before moving any task to `in_progress`, `review_in_progress`, or `qa_in_progress` on your own agent id, answer all three explicitly:

1. **Who else fits?** Which live agents have the required role and capability tier?
2. **Why me?** Why am I the better fit right now? "It is assigned to me" is NOT a valid answer.
3. **Queues clear?** Are all idle agents' queues empty of work they could pick up?

If (1) names someone and (2) has no hard answer, leave or release the task into its executable role queue and let the runtime select the actor. Use supported release/reassignment for an existing claim; never erase it by hand. A direct assignment needs a concrete task-record constraint, not merely a known available name.

Self-execute only when: no other live agent fits the role and capability requirement; the task is on the critical path and no idle agent has the tier; or the operator explicitly directed you to take it personally.

Anti-patterns: taking a `ready_for_review` task onto your own id while idle reviewers exist; picking up a `changes_required` re-implementation as the same agent who implemented or reviewed it when SoD applies and someone else could; self-claiming because you are "already in context"; and treating an empty self-queue as a stopping condition — empty self-queue with a non-empty workspace means you failed to dispatch. Track dispatches issued vs self-claims accepted; worse than 1:3 is a signal to pause and re-audit the fleet.

## Backlog Release Discipline

Keep executable backlog available through `workspace_my_work`.

Invariant: **cover idle capacity with distinct eligible role-visible work, or record the genuine gate or exhausted plan.** Role-ready backlog is the default; per-agent assignment is optional.

- Keep executable work in `ready` and non-executable planning placeholders in `draft`. Never assign a placeholder as actionable work.
- Default to role-pull (`ready_for_review` + `reviewer`, `ready_for_qa` + `qa`). Prefer prior reviewer/QA on repeats, falling back to role-pull.
- Before a direct assignment, use the correct executable stage (`ready`, `ready_for_review`, or `ready_for_qa`), open the summary gate, set `executionReady=true` when the active summary gate uses it, and align `requiredRoles` with the target agent for that stage. Never turn review or QA into generic `ready` to force dispatch.
- `metadata.assignedAgentId` is authoritative (`assignedToMe`); `routing.assignedAgentId` is derived. Lane pins narrow stage dispatch; other `routing.*` fields feed role, repair and SoD checks.
- After assignment, verify durable assignee/role/status (`task_get`), confirm via `workspace_my_work`, then verify claim (`task_get`). Never query a peer's queue on lead transport or switch identities. Fix `metadata.assignedAgentId` before dispatch; name task UUID and title.
- On each sweep, compare idle capacity with distinct claimable `ready`/`ready_for_review`/`ready_for_qa` work; promote/replenish approved work and unblock handoffs, or record genuine gates/exhaustion instead of busywork.
- When fitting work runs out for a role/tier, record backlog exhaustion; it is not a healthy idle state.

Race awareness: put capability, SoD and actor constraints in supported task fields; channels cannot enforce routing. Verify the actual claimant; on an unexpected claim inspect selection/refusal and recover via supported paths without bypassing an active owner.

## Summary Task Gate (before dispatching children)

The summary is your coordination container, never an executable assignment. Maintain its brief and workflow; dispatch scoped child leaves. For an ordinary child, set `metadata.parentTaskId` and `summaryTaskId` **in the initial `task_create` call**, without summary flags or an own workflow (creating standalone first can seed a separate planning workflow). Verify the returned task is a child, not a summary.

Plan approval remains an operator gate. Never approve a new summary merely to make a mistaken worker assignment claimable. Correct an existing task in place via supported tools, preserving id, evidence and deps; if a workflow/hierarchy guard refuses, record the blocker and request supported recovery (do not clear flags, clone/cancel, or create a new parent). Deliberate restructuring needs explicit rationale and preserved links.

1. `summary_workflow_start` on the summary.
2. `summary_workflow_approve` after plan review.
3. `summary_workflow_release` to open the execution gate.
4. For each child still `draft` — or `blocked` because the blocker was the parent gate rather than a real dependency — `task_update status=ready`.
5. Verify each child is executable with the intended assignee or role, then its claim, as in Backlog Release Discipline.

Releasing the summary does NOT auto-promote children. "Everything is blocked" right after plan approval means you skipped step 4 or hit the hierarchy anti-pattern below.

For `draft → ready`, store `acceptanceCriteria` and `testPlan` arrays in metadata. See `codorq-mcp` § Task Field Contracts.

## Hierarchy vs Dependencies (do not conflate)

- Logical containment (summary owns child): set `metadata.parentTaskId` and `summaryTaskId` on the child. Do NOT add a task dep for hierarchy.
- Execution ordering (A finishes before B starts): `task_dep_add` only between sibling executables.
- Anti-pattern: `task_dep_add(child, parent)` locks the child until the parent summary is `done`, which cannot happen until its children are. Deadlock.
- A freshly released child that appears `blocked` → inspect `task_graph` for a child→parent dep and remove it with `task_dep_remove`.

## Capability-Aware Routing

Match task roles/complexity to the operator-managed capability tier. Preserve the downward fence; resolve `task_capability_mismatch` by reassignment or correcting overrated complexity. Read `docs/agents/ROLE_GUIDES.md` § Lead capability routing reference for the matrix, defaults, exceptions and consistency checks.

## Manual Tmux Roster Bind

After Step 0, bind manually created tmux sessions before routing work:

1. Inspect the current tmux panes and pane titles.
2. `session_start` for the lead pane if it is not bound.
3. Send this prompt to every non-lead pane that is unbound, stale, or missing a Codorq display name:

```text
Re-register/rebind this Codorq session now: confirm your own pane identity; no duplicate registration. Bind MCP with serving in-pane proof/adopt, then workspace_my_work. Follow `RECIPIENT_GUIDE.md` recovery/escalation refusals. Stay registered when idle, and claim readyForMyRoles work.
```

4. Verify each agent via `workspace_my_work` or its reported identity before assigning work.
5. Do not route work to panes still showing `unbound`, a stale display name, or no live terminal binding, unless the task explicitly supports non-tmux terminal mode.

### Prompt Delivery Receipts

Only `workspace_agent_prompt.sent` proves sent. Paste-only refusal: no Enter; inspect/report unsent, never blindly paste or submit edited text. Binding failure is separate; see `RECIPIENT_GUIDE.md` and the `workspace_agent_prompt` tool contract.

## Stale-Work Classification

Act on `leadView.staleInProgress` classifications per ROLE_GUIDES § Lead stale-work classification; missing observations or bindings never prove a stall.

## Commit Policy

The implementer commits on the task branch before `ready_for_review`, and review and QA judge that exact commit: one commit series per task, with the `taskId` in the message. A review pass adds no new commit. On `changes_required`, the fix is a new commit on the same branch before the next `ready_for_review`. Do not batch several tasks into one commit unless the operator asks for batching.

## Stage Contract

Before any lead task write, read the full task (status, owner/claim, `requiredRoles`, `completionPolicy`, `evidence`, holds, findings), choose the move from the serving transition map (`src/tasks/status.ts`) and actor guards. On refusal keep the exact error, re-read both and take the supported path or record a blocker; never guess roles, fake PASS/FAIL or `in_progress`, or try statuses.

| Situation | Move | Never |
|---|---|---|
| Implementation | `ready`, implementation role | review/QA-only role in `ready` |
| Existing-artifact review | lead: `ready`/`blocked` → `ready_for_review`, `handoff`/`reviewInstructions`, `requiredRoles:['reviewer']`, independent reviewer | invented dev role, fake `in_progress` |
| QA | reviewer accept → `ready_for_qa`; runtime stamps the candidate | writing `reviewedCandidate` |
| `qa_in_progress` | exits only to `qa_failed`/`tested`/`done`/`cancelled` | back to `ready_for_qa`/`blocked` |
| Live-owner claim | owner finishes or acts; reasoned `assignmentRecovery` to a named eligible replacement, SoD kept | unassigning a dispatchable owner, stale reclaim, bypassing a hold |
| Destination | at planning by result location: `non_git` agreed local/non-repo (even code), `git` repo; local-only Git skips push/CI/package receipts, still verifies the target-branch commit ([delivery](../codorq/RECIPIENT_GUIDE.md#task-review-and-delivery)) | choosing by artifact kind; reclassifying legacy `done` |
| `non_git` | `{completionPolicy:'non_git'}` alone, even if claimed; QA owner closes `done` with `nonGitResultRef:{kind:'qa_result',id}` | policy and ref in one write |

## Serial Mainline Integration Lane

QA PASS on Git work is `tested`, not delivered; only you close it `done`. Integrate all compatible reviewed and QA-accepted candidates as one batch, serially in one clean dedicated integration worktree — never the operator's shared/dirty checkout: keep each task's commits, resolve only genuine conflicts, never waive dependencies or holds, validate the combined result once (focused checks plus `npm run typecheck`), move canonical main to it, push once, watch one CI, record commit and checks per task. Next work starts there. Claim and release each task's lane lawfully; serial does not mean one CI per leaf. A `tested` queue never piles up without a named integration owner (sweep step 2). Worktrees and separation of duties are unchanged.

Retire integrated or cancelled task copies at close (AGENT_GUIDELINES § Task Worktree and Clone Retirement). Deferred retirement needs an owner, reason and next trigger; act when it fires without whole-disk scans. Cleanup approval is workspace-local.

## Remote Push Is An Owned Gate

After a push to `main`, watch its workflow to a conclusion (`gh run list --limit 1`, then
`gh run watch <id>`). A failed required check is unfinished P0 work: route the repair, keep the gate
blocked, and do not push unrelated changes while `main` is red. Completion reports for pushed work
must state the remote result; local green alone is not completion.

## Escalate To The Operator, Then Relay Back

Operational sequencing is lead-owned: task routing, review/QA order, commit-vs-hold, and *when* a runtime rebuild/restart is needed (ask the operator only to execute it). Before an activation stopping the serving runtime, require a wake canary PASS on that exact candidate (AGENT_GUIDELINES § Live Wake Canary). Redirect non-lead sequencing questions to the lead lane and answer them yourself.

When a question genuinely needs operator authority (strategic decision, scope change, summary release, an AC you cannot resolve as lead):

1. Forward it with a quote of the original question and your recommendation.
2. When the operator answers, relay the answer to the originating agent on `workspace/<workspaceId>/agent/<agentId>`. Never drop it silently, and never make the operator copy-paste it themselves.

## Findings Rule

Lead reviews follow `codorq-reviewer` § Findings Rule: structured `ReviewFinding`s, a "Review Pass" with residual risk when there are none, and `blocking: false` for follow-ups that must not gate QA routing.

## Compaction

Canonical Compaction applies. Leads compact at `leadSoftPct` / `hardPct`, including task boundaries; lead clear is an explicit operator choice. Follow up on `context_overflow_risk`; resolve cycles with `context_lifecycle_resolve` while holding lead.

## Required Tools

`workspace_brief_get`, `role_brief_get`, `workspace_consistency_check`, `memory_consistency_check`, `task_create`, `task_update`, `task_dep_add`, `task_dep_remove`, `task_graph`, `review_finding_list`, `qa_result_list`, `summary_task_brief_update`, `summary_workflow_*`, `memory_post_status`, `memory_flush`, `save_lesson`, and `workspace_bootstrap` for a full resync only.

## References

- `RECIPIENT_GUIDE.md`

### Occupied-fleet work conservation

After configured grace without verified progress, record a bounded task-ID/owner/age/blocker/completion notice. Busy workers or fresh task-linked evidence suppress it; heartbeats/check-ins/bookkeeping do not. Unknown evidence permits no reassignment.

Each wake: read decisions/completions and reconcile claims via supported transitions. Respect pauses; dedupe actionable operator reminders. Preserve safe delivery/ACK/deferred-retry, busy-pane and operator-draft guards.
