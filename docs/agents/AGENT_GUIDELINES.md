# Codorq Agent Guidelines

Managed fresh and resumed agent launches preserve the launcher process's explicit nonsecret `CODORQ_PG_SSL` setting without loading shell rc files. Configure the supported launcher/service environment or operator launch profile first; existing clients need an authorized same-conversation relaunch and normal identity check-in, not a new registration or only a tmux environment update. See [agent launch TLS settings](../user/CONFIGURATION.md#agent-launch-tls-settings).

<!-- unexpected-agent-loss -->
Loss creation requires prior usability in the same generation or durable matching-session binding/process evidence; fresh registrations and dispatch-only ghost-window guards do not create incidents or recovery wakes. Healthy actors receive no incident metadata write. Resolved historical rows leave the observation scan unless a later expiry represents a new loss. Unreadable retention remains strict for writers, while lead reports display a diagnostic-only operator action without resetting or replaying it.

Unexpected capacity loss is a separate fleet concern from stalled tasks. The existing scheduler records per-agent/session-process-generation incidents in agent metadata unexpectedAgentLoss without refreshing heartbeat, updated_at, status, roles or identity. Heartbeat age alone is never called process death. Existing pauses, family disables and quota suppression suspend new recovery/notices while retained incidents stay visible. The guarded normal prompt path is attempted at most once per incident only after current identity/process-lifetime verification; expired identities retain their exact refusal and the held expired-recovery work is not enabled. An initial lead notice and at most two ten-minute reminders are requested; a new refusal code or lead owner receives one material-change notice (at most 32 distinct material keys per incident). Unresolved losses stay in lead fleet reports and compact check-in receipts after acknowledgement and after notice budgets expire. The lead must leave an owner, next action and deadline before concluding no work. Resolution requires verified same-identity dispatchability or the existing supported current-generation explicit exit/planned-offline disposition; an old generation's exit cannot clear a newer incident. Sent/submitted, consumed, acknowledged, acted-on and resolved remain separate facts. This source addition requires independent review and admitted validation before any installed-runtime claim.

Every ordinary lead turn, `c`, and wake—including substantive questions or status requests—checks the live fleet, starts with inbound messages and fresh `workspace_my_work` (including after compact), and replenishes a useful batch of distinct executable role-ready tasks from the approved active plan (counting multi-role capacity once) before ending the turn, alongside the normal reply. Let the runtime pick and wake by default (per-agent assignment is an exception), keep approved independent work moving while a separate CI, deployment or operator hold waits, and verify pickup or record the specific refusal (or owner, real blocker and verified next action) while preserving explicit stop/pause, checkpoint, SoD, release and operator gates without busywork or duplicate notices. Advance one exact QA-accepted candidate through the serial integration lane while other agents continue authorized work; ready, a sent wake and `tested` do not prove delivery. Every actual transition into ready rechecks scope intent; unchanged ready claims do not. Scope declarations must match the membership root: an intentional Backlog/future scope needs an explicit matching declaration, not a guessed active-release assignment. Source templates use existing skill synchronization/drift checks; installation and loaded-session guidance are separate evidence.
## Manual capture-to-reuse memory loop

The opt-in `memory_loop` protocol separates capture, independent review, strict apply/index, scoped lexical/vector/hybrid retrieval and explicit task use; see [the action contract and unexecuted product-corpus recipe](../memory/MEMORY_LOOP.md) for role, configuration, failure and real-provider acceptance gates.


A post-pause old heartbeat does not by itself mean a bound CLI disconnected. Dispatch can verify the same active session, stable pane, live recorded process and current family CLI without writing a heartbeat. Missing or conflicting ownership evidence remains refused; verified availability never counts as a wake ACK.

Independent review and QA remain the automatic default. A verified operator or the active workspace lead may deliberately authorize one named agent for the current queued stage and exact candidate, using `metadata.routing.sodException`. Routine assignment does not authorize a conflict. Agents execute a valid recorded exception without re-deciding that authorization; claims still enforce identity, role, capability, holds, state and evidence. The runtime labels the result as using an exception, not independent verification. See [the tool contract](../user/TOOLS_REFERENCE.md#explicit-task-stage-sod-exception).

For manual Codorq Codex panes, use `codex --no-daemon`, including the first (`codex --no-daemon resume <conversation-id>` on resume). The shared Codorq runtime is separate. Verify the actual tool-shell ancestry even with this flag: an explicit local launch or an existing-thread resume can still yield a detached executor. A hook-registered identity with `unbound_caller` needs serving in-pane proof/adopt, never a second registration. A helper pane miss is not a mint refusal; follow [the exact own-pane recovery procedure](../user/TOOLS_REFERENCE.md#codex-hook-registration-versus-mcp-binding), including scoped native escalation for denied ancestry.

Workspace evidence metrics distinguish an active status claim from observed execution. The UI shares the runtime freshness classifier and workspace evidence window (90 seconds by default); review and QA use the claim's current-stage transition, so an earlier-stage ping does not prove current work. No execution record is unobserved. Progress counts non-cancelled, non-summary executable leaves; `done` is recorded completion, `tested` awaits integration, and delivery-proven counts require a complete accepted-candidate-bound recorded receipt. Every snapshot shows its observation time. Historical statuses are never rewritten by metrics. Seven-day cycle and first-pass samples use status-transition event time and current scope membership, excluding missing lifecycle origins; context pressure is not consumption and token consumption, cost and utilization remain unavailable.

A genuine current-round QA PASS can move Git work to `tested` even when the historical implementer is paused or its family is disabled in the workspace. Completion preserves source, reviewer and QA attribution. An explicit eligible delivery assignee or assignment clear takes precedence; otherwise an eligible live integration owner or implementer receives delivery work. If neither is eligible, delivery remains unassigned for lead routing. Disabled families still receive no new claims or automated wakes.

Repeated sweeps route each blocking finding generation once. An eligible implementer keeps an active correction claim; an exact-commit correction handoff stays available for independent review. New or reopened blockers and candidate changes require fresh correction routing. Open blocking findings still prevent QA advancement and completion, and reviewer/QA separation of duties and workspace holds still apply.

Replacement identities inherit review/QA conflicts from explicit runtime recovery records, including multiple hops. Pane reuse, duplicate cleanup, labels and legacy JSON hints do not establish lineage. An authorized explicit rotate with a verified successor records continuity; ambiguous legacy records require operator verification before recording recovery. Finding verification remains independent during correction; implementers may append correction evidence without resolving findings, including evidence and handoff on a `changes_required` task assigned to them, which is not a review decision. Result authors must be active; transport-dead authors first recover their transport. Keep original source actors in evidence. Missing, cross-workspace or cyclic lineage fails closed; rotation never grants lead authority.

Context lifecycle: A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any non-lead agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred below the configurable waiting-task compact threshold (`waitingCompactPct`, default 80%, Claude 50%); at or above it, compact is requested even below `softPct`, subject to the other policy gates. Leads maintain coordination context and honor `leadSoftPct` across active and waiting states. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset.

These guidelines apply to all supported agent families:
- Codex
- Claude
- Antigravity

For a high-level overview of the system architecture, see the **[Architecture & Design Entry Point](../architecture/ARCHITECTURE.md)**.

They define the default MCP usage pattern, memory behavior, and task discipline for Codorq v2.


Automated worker wakes require currently executable owned or claimable work. The runtime rechecks the semantic task queue before terminal delivery; role broadcasts require owned work, and a completed handoff wakes its actor only for another executable task. Empty or human-waiting queues remain silent, with `no_executable_worker_work` recorded for a refused delivery. Heartbeats maintain liveness without starting a turn. Direct agent/operator instructions, lead coordination, and checkpoint recovery use separate delivery paths. An explicitly addressed direct-channel follow-up to an agent that owns an active task (`in_progress`, `review_in_progress`, `qa_in_progress`) can wake that same live idle owner without changing its claim, or wait while its pane is busy and be delivered once when it is idle; the wait is cancelled when the agent's session or binding changes, the task ends or moves to another owner, or the agent checks in. The wake never acknowledges the message: it stays in the check-in inbox until the recipient acknowledges the page it read. Watchdog recovery requires a currently owned active task that is not waiting for a human decision.

Lead attention posted while the lead is working remains pending for terminal delivery. Routine lead wakes use one durable slot per exact runtime session across MCP requests, channel attention, scheduler retries and restarts. Busy ticks coalesce the latest state instead of queuing prompts; unread tasks and completion milestones remain durable. A verified `workspace_my_work` check-in acknowledges a submitted routine wake. Newer genuine bound work in the same current lead session can instead mark an older pending or reserved slot `superseded`, rotating its delivery token while retaining the latest attention and normal cooldown. Supersession does not acknowledge unread message bodies; read the addressed channels at a safe boundary. Session heartbeats, scheduler keepalive, inbox hints, timeouts and arbitrary actor IDs cannot supersede a slot. Newer delivery generations and busy panes, partial input, operator drafts and native decisions remain protected. Acknowledgement retains the configured cooldown (normally at least 120 seconds). When eligible work still needs attention and the lead is idle, the scheduler may retry the same acknowledged generation after the cooldown. Each generation permits one new pending wake. Unacknowledged lead completions and addressed notices remain eligible for a reminder after cooldown even when the work queue is unchanged. Explicit operator directives and context recovery retain their existing authority and safeguards. Recent bound non-lifecycle MCP calls and actual pane/turn activity defer injection; operator input and workspace pause still prevent delivery. The idle report exposes a bounded diagnostic of the exact current lead-session cadence slot; scope, session or read uncertainty is shown as unknown, and the snapshot is not evidence of terminal delivery, acknowledgement or crash-safe capture.

During long work, inspect `task_activity_ping.channelAttention.readRequired` at the next safe boundary and before another long tool group. Read and drain `workspace_my_work.inbox` and use `channel_read` for full instructions; `channelAttention` is only a sample. Checkpoint source preparation before following a genuinely higher-priority authorized instruction. Running admitted tests or process groups must honor their stop/completion/closure contract before switching. Priority grants no execution permission, identity replacement, busy-pane input, modal bypass or draft overwrite. The hint is bounded, read-only and may repeat: it neither marks messages read nor advances cursors or consumes wake slots. The ordinary heartbeat retains its existing activity semantics.

Before routine terminal delivery, pending-slot persistence precedes renewed recipient, claim, hold, process and composer checks. A proven refusal before any paste or key attempt returns only its own token to attention; an uncertain terminal write stays pending unless a verified recipient check-in acknowledges it or newer genuine current-session work supersedes its generation. After the final awaited hold read, routine delivery evaluates the caller claim together with the current pending token and state before synchronous native process/composer inspection and write. Protected approval delivery retains its caller-claim-before-hold ordering.

For Claude API-error ends and hook upgrades, follow [Claude hooks after an upgrade](../user/CONFIGURATION.md#claude-hooks-after-an-upgrade). A missing `StopFailure` hook can leave active-turn protection in place; preserve identity and ask the operator to verify wiring rather than deleting markers or manufacturing pane proof.

Role-ready scheduler selection uses asynchronous observations of the current bound terminal for a native decision dialog, active work, queued wake or operator draft before assigning new work. It can select another eligible actor or record the exact refusal and wait for the next ordinary sweep. This does not release held claims, override lane pins or relax roles, separation of duties, capacity, identity or delivery guards; a later clear terminal state is evaluated afresh. One selection pass shares a binding/session cache with a 750 ms aggregate deadline, 250 ms per capture, eight target scopes and two concurrent capture requests; timeout, unreadable or expired observations defer assignment. Custom synchronous delivery adapters need an explicit asynchronous capture adapter; they are never wrapped as native asynchronous probes.

## Recommended Skill Composition

When your client supports repo-local skills, use them in layers:
- `codorq` — the canonical bootstrap contract. Load it once per session, first. It states the
  runtime model, identity and pane-binding rules, check-in and execution discipline, durable
  writeback, and the safety prohibitions (including the non-lead rule that you must never call
  `workspace_clear_lead` or `workspace_claim_lead`) exactly once.
- one role skill, for your execution loop:
  - `codorq-lead` only when you are explicitly acting as lead
  - `codorq-worker` for `dev` / `maintenance_dev` / `docs_dev` / `backend_dev` / `frontend_dev`
  - `codorq-reviewer` for `reviewer`
  - `codorq-qa` for `qa`
- on demand only, when your harness or a recovery path actually needs it:
  - one family skill — `codorq-codex`, `codorq-claude`, `codorq-antigravity`
  - `codorq-mcp` for the full MCP surface and session-recovery sequences

The role, family, and MCP skills carry only what is specific to them; they do not repeat the
canonical contract. Loading the canonical skill plus one role skill is therefore both smaller
and complete — loading the old `codorq-mcp` + family + role trio without the canonical contract
leaves the shared rules unread.

This is preferable to one giant skill or twelve duplicated family-role skill copies.
For plain `c` check-ins on non-lead sessions, do NOT load `codorq-lead`.
Once per session means once: a later `c` or `codorq-wake:` sweep in the same live session does not
re-read a skill it already loaded — see [Check-in Shortcut](#check-in-shortcut).

## Developer Role Hierarchy

To simplify task routing, Codorq uses a generalist umbrella for development:
- **`dev`** satisfies requirements for `dev`, `frontend_dev`, and `backend_dev` only.
- **`maintenance_dev`** is for routine low-risk upkeep: `rg` audits, link checks, terminology sweeps, docs hygiene, changelog updates, simple test/fixture maintenance, dependency metadata checks, and generated artifact checks. It only satisfies `maintenance_dev`.
- **`docs_dev`** is for README/CHANGELOG/docs refreshes, tutorials, guides, skill/template changes, release notes, terminology migrations, documentation audits, and visual-explainer content preparation.
- Specialist roles (**`frontend_dev`**, **`backend_dev`**, **`maintenance_dev`**, **`docs_dev`**) only satisfy themselves.
- **`reviewer`**, **`qa`**, and **`lead`** are independent and non-hierarchical.
- Do not route lead decisions, reviewer/QA gates, architecture choices, broad refactors, risky UI/backend implementation, or security-sensitive changes to `maintenance_dev`.

Registering as `[dev]` is the standard for most development work.

## Operator-Facing Naming (Display Names First)

Startup, `workspace_my_work` (including compact/receipt), and checkpoint reinjection emit the reminder and available names/titles. This is a generated-output guarantee, not a guarantee that models follow it later; the rules below remain the behavioral contract.

When you write any operator-facing text — terminal status lines, channel posts, task handoffs, review/QA summaries, lead routing notes, restart announcements — refer to agents by `displayName` / `operatorLabel` (also called the callsign) **first**, not by raw backend agent id.

Backend ids (`claude-example-1`, `codex-example-1`, `antigravity-example-1`) churn across re-registrations and warm restarts; display names (`cl-example-1`, `cx-example-1`, `ag-example-1`) are stable identity for the operator.

Identity terms:
- **Backend agent id** is the immutable durable key used in MCP arguments, task metadata, review findings, QA results, and audit trails.
- **Logical display name** is the technical continuity label stored with the agent record, such as `codex-example-47`; it may retain high-water numeric history.
- **Operator callsign** is the visible label, such as `cx-example-alpha`; pane titles, roster views, dispatch prompts, and human-readable status should prefer it. Callsigns are allocated from live workspace slots, so expired or phantom registrations do not force operators to use large numeric labels. When routing manually, combine the visible callsign with the tmux pane id when available. Passing a callsign-shaped `metadata.displayName` (or `metadata.operatorLabel`) to `agent_register` applies it as the callsign instead of allocating a slot, so a restarting session keeps the name the operator already uses; it falls through to slot allocation only when that suffix is held by another live agent, and a `-lead` callsign is never granted to a registration that did not ask for the lead role.

Rules:
- **Default human label is the display name.** Use it as the subject of any sentence about an agent.
- **Backend id is diagnostic only.** Include it in parentheses, after the display name, when it helps diagnose routing/session bugs, MCP rebind issues, or ambiguous identity recovery — and only when it actually helps.
- **Task references are title-first.** In operator-facing summaries, use `<task title> (<taskId>) -> <status>` or `<summary task title> > <task title> (<taskId>)` when summary context matters.
- **Direct operator communication is title-first.** When speaking directly to the operator in terminal prose, channel messages, prompts, or handoff text, never use a bare task id, short id, or external ticket key as the primary reference. Use a short human title first and keep the Codorq id only as secondary debug context in parentheses.
- **MCP calls, task metadata, `actorAgentId`, `assignedAgentId`, `priorAgentId`, durable references, and tool arguments still use the backend id.** This rule is about human-readable output, not the typed API surface.
- **Self-reference** in status/handoff: lead with your own display name, then your role badge. Example: `cl-example-gamma [dev]`.

Examples (good):
- "Routing finding to `cl-example-alpha` for re-review."
- "QA pass recorded by `ag-example-beta`."
- "`cx-example-3 (codex-example-1)` is currently in_progress on `Example output contract task (11111111)`." — backend id included because the message is a diagnostic note about a stuck session.

Examples (avoid):
- "Routing finding to claude-example-1." — raw id only.
- "Agent codex-example-1 reviewed the task." — should be `cx-example-1` first.
- "Ready, assigned to codex-example-17 (dev) — 4 parallel: - 22222222 web-app: render embed tab type ... QA owner qa-15" — backend-first and task-id-first.

Examples (task-title-first):
- `Ready: Web app: render embed tab type (22222222) assigned to cx-example-alpha [dev]; 4 parallel tasks active. QA owner: qa-15.`
- `In progress: Example output contract task (11111111) -> review_in_progress; reviewer: cx-example-4 (codex-example-2).`

This rule applies recursively to skill templates and downstream guidance: any shipped Codorq doc, skill, or generated brief that names agents should lead with the display name, and any operator-facing task reference should lead with the task title. See per-role skill files (`codorq-lead`, `codorq-worker`, `codorq-reviewer`, `codorq-qa`, `codorq-mcp`, `multi-agent-plan-execution`) for the role-specific application of the same rule.

## Core Rule

Treat Codorq MCP as the source of truth.
Do not rely on terminal chat history, channel traffic, or guessed SQL for state.

MCP is the durable typed control plane: use it for task ownership/status, review findings, QA results, memory, workflow gates, channel posts, and check-ins. MCP validates transitions, records audit events, and updates the same backend used by the operator UI.

Channel is transport. The channel socket exists for low-latency attention, presence, hooks, terminal push, and live UI streaming. Agents normally consume channel messages through `workspace_my_work.channelAttention` and post with MCP `channel_post`; they should not connect to the raw socket during normal work.

CLI fallback is allowed only as a thin wrapper around the same backend when MCP tools are unavailable after supported hydration/retry, or for operator/admin recovery. Do not use raw DB writes, socket-only coordination, or terminal chat as a substitute for durable MCP state.

## Low-Noise Operator Reporting

Codorq MCP calls may already be visible as tool transcripts in the terminal. Agent prose should not repeat those raw JSON payloads unless the operator explicitly asks for full detail.

Default reporting style:
- For routine `c` check-ins, summarize current work, claimable work, and the next action.
- For task routing, state `<task title> (<taskId>) -> <status>` plus only the evidence that matters.
- For review, state pass/changes-required and finding titles or count; structured findings live in Codorq.
- For QA, state pass/fail and executed checks; structured QA results live in Codorq.
- For lead sweeps, state routing decisions, blockers, and escalations; do not echo the full workspace payload.
- Treat separation-of-duties as decision logic, not routine operator narration. If SoD passes, claim the work and report the result. Mention SoD only when it blocks, requires a lead/operator override, or explains an unusual reroute.

Avoid duplicating:
- timestamps and update metadata
- empty arrays and null fields
- routing internals unless they explain a blocker
- routine SoD self-justification such as "I am neither the implementer nor reviewer, so I can take this"
- raw IDs without titles
- full `workspace_my_work`, `task_update`, `review_finding_list`, `qa_result_list`, or `task_graph` JSON

## Coding Discipline For Implementation Work

Language models make predictable mistakes. Use a process that prevents them instead of relying on a plausible first answer.

Before editing:
- read the relevant files and existing tests
- check imports, local helpers, conventions, and dependencies with real evidence (`rg`, file reads, manifests)
- define the observable success criterion and the narrow approach
- state important assumptions or uncertainty only when they affect the implementation

While editing:
- prefer the simplest change that satisfies the current acceptance criteria
- keep the diff minimal; do not reformat, rename, reorganize, or refactor unrelated code
- avoid speculative abstractions, generic helpers, configuration, or dependencies unless the task explicitly justifies them
- diagnose failures from the complete error/stack trace and change one thing at a time
- fix root causes, not symptoms

Verification:
- for bug fixes, reproduce the bug where feasible, add or update a regression test, then fix it
- only claim tests/typecheck/build passed when you ran the command in the current session or cite explicit prior evidence
- if a behavior is hard to test, treat that as design feedback and call out residual risk

Common failure modes to stop and reconsider:
- **Kitchen sink:** expanding a small task into a broad refactor
- **Wrong abstraction:** introducing structure before there is real duplication or complexity
- **Optimistic path:** implementing only the happy path while ignoring validation and edge cases
- **Runaway refactor:** continuing to edit unrelated parts of a file because they are nearby

## No Guessed SQL

Do NOT attempt to guess the database schema or run raw SQL queries against Codorq storage (SQLite or Postgres) unless:
1. You have first inspected the schema using `run_shell_command`.
2. There is no MCP tool that performs the required action.
3. You are explicitly performing maintenance or recovery as requested by the operator.

Always prefer MCP tools for task management, findings, QA results, and memory. MCP handles event logging, validation, and notification that raw SQL bypasses.

## Protected Command Approval Boundary

Ordinary chat text is not permission to run a protected shell command.

When a command requires sandbox, filesystem, network, GUI, destructive-action, or other native CLI permission, the agent must request that permission through the client/tool's typed approval mechanism (for example a `require_escalated` tool call or the family-specific native permission prompt). Do not treat a normal operator message such as "approved", "go ahead", or "you have approval" as authorization to bypass that typed prompt.

Codorq approvals, task-plan approvals, `approval_create` / `approval_resolve`, `waiting_for_human`, channel messages, findings, and task metadata are durable workflow state. They can explain why permission is needed, but they do not grant protected command execution by themselves. If the required typed permission prompt is unavailable, stop, record the blocker through Codorq, and ask the operator to use a supported approval path instead of executing the command.

When you ask the operator to resolve an `approval_create` request, give them its `operatorLinks.url` and both `approveCommand` and `denyCommand` exactly as returned, or the returned `commandsUnavailableReason`. "Approve <approval ID>" alone is not enough. Never run those commands yourself, and say plainly that the approval is Codorq workflow state, not a native permission for the command it concerns.

Safe wording:
- "I need to run `<command>` with protected permissions. I will trigger the native permission prompt now."
- "I cannot execute `<command>` from chat approval alone. Please approve the typed permission prompt."

Unsafe wording:
- "Reply `approved` and I will run the protected command."
- "Your chat approval is enough for me to execute the sandbox/network/destructive command."

## Required Start-of-Session Protocol

At the start of a session, every agent should establish its identity and context.

### Startup Shortcut

Treat `start codorq` as the standard startup or rejoin intent.

Expected behavior:
1. Resolve the workspace from the current repo/cwd when possible.
2. Load startup context (`workspace_bootstrap` and, when helpful, `workspace_brief_get`). Check `executionMode` (task vs channel).
3. Re-register with `agent_register` if identity is missing, stale, or the shared runtime has restarted.
4. Call `session_start` when the current terminal or harness session should be addressable.
5. Finish with `workspace_my_work` to load the current actionable slice.

Do not treat `start codorq` as a lightweight refresh. It is the recovery-safe path after runtime restarts or unclear identity state.

**Fresh non-Claude agents (Codex, Antigravity, OpenCode): a live session is required before `workspace_my_work`.** It returns `errorCode: "agent_not_live"` with a `requiredAction` hint if none exists yet. Claude Code gets a `SessionStart` hook. Codex has no native SessionStart hook, but its configured notify startup registers with the rollout's selected model and the process-owned pane on the first write. For manual MCP startup in these families, call `session_start({ agentId, workspaceId, ...pane/session params })` after `agent_register`, or pass pane evidence as top-level `agent_register` arguments (`primaryPaneId`, `tmuxSessionName`) to bind at registration. Pane coordinates inside `metadata` are ignored. Fresh registration now creates a runtime session and authenticates its original MCP transport even without pane evidence; terminal onboarding still requires `session_start` with native own-process evidence. It stays `needs_rebind` until then.

OpenCode runs by default as the native TUI with Codorq MCP; the operator starts it and types the first check-in; once the identity is registered with its `$TMUX_PANE`, automated wakes and pushes are typed into the idle TUI, and a headless identity without a live pane binding is attention-only (refused with `opencode_native_tui_attention_only`; instructions arrive through channel attention). The OpenCode conversation id is never a Codorq agent id or runtime session id, so an OpenCode agent must still complete the same MCP `agent_register` / `session_start` / `workspace_my_work` sequence. When a roster entry opts into the experimental linear adapter (`openCodeMode: "linear"`), adapter restarts reuse the OpenCode session without minting or guessing a Codorq identity; attached turns are deadline-bounded, duplicate generic wakes coalesce, specific instructions take queue priority, and a timeout/failure is handed to Codorq as a non-dispatchable transport stall until a later prompt succeeds in the same session.

### Check-in Shortcut

`c` is the operator attention keyword for routine workspace refresh.

Sending `c` tells an agent to immediately:
1. Call `workspace_my_work` to refresh assignments, in-progress work, and role-ready tasks.
2. If the Codorq MCP tools (`mcp__codorq__*`) are initially missing, first attempt supported tool discovery or tool-list hydration, then retry `workspace_my_work` or `agent_register`. If the tools remain missing, report a clear tooling problem and stop.
3. Drain `inbox` while `hasMore` (call again with `cursor: nextCursor`), act on or durably disposition each item, then pass that `nextCursor` as `acknowledgeCursor`. `channelAttention` is a prioritized sample, never proof that nothing is pending.
4. Resume `myInProgress` work if present; otherwise start the highest-priority `ready` task in `assignedToMe`; otherwise claim the highest-priority claimable `ready` task in `readyForMyRoles`; otherwise stay in presence mode.
5. Report queue-empty status only if all three queues are empty.

`c` does **not** trigger re-registration, lead claims, startup recovery, or a re-read of skills this session already loaded. Use `start codorq` for those.

An already authenticated MCP transport can recover its own detached runtime session during check-in when the active identity, stored session and current channel-state occupant match the same live pane. Historical replaced bindings do not override that current occupant. A fresh transport, another identity, missing or conflicting presence, an intentionally offline session or a retired identity cannot use this recovery. Refused check-ins do not refresh the session, renew work activity or acknowledge a wake; successful check-in renews work activity only after validation establishes the exact active recipient session.

A check-in in a live, already-onboarded session is an execution sweep, not onboarding. Skill bodies stay in the session that loaded them, so re-reading the canonical contract or a role skill on every `c` or `codorq-wake:` line spends startup context again and delays dispatch without changing anything you know. Loading is correct in exactly three places: the first Codorq turn of a session, a genuinely new session (a restart, a rotated pane, or the session a task-boundary `/clear` starts), and the first use of a role, family, or MCP skill this session has not loaded yet — a role you were just given, or a `codorq-mcp` recovery path you have not read.

Do not substitute `npm run dev -- c`, direct HTTP MCP calls, raw SQL, raw socket calls, or local CLI recovery for a normal `c`. CLI fallback is only for MCP tooling failure after supported hydration/retry or for operator/admin recovery, and it must stay a thin wrapper over the same backend.

All supported terminal agent families (Claude, Codex, Antigravity) respond to `c`. Each family skill (`codorq-claude`, `codorq-codex`, `codorq-antigravity`) documents the exact sequence for that family.

The runtime scheduler may also wake a bound agent automatically. An automated wake is **never** delivered as a bare `c`; it arrives as a self-describing, source-tagged line beginning `codorq-wake:` (runtime-originated, not operator-typed). Treat a `codorq-wake:` line exactly like a `c` check-in — run `workspace_my_work` and resume assigned work — but do not confuse it with operator-authored input.

### `codorq-compact` Directive (Mandatory Checkpoint-Then-Compact)

When your context window fills, the runtime injects a source-tagged line beginning `codorq-compact:` (e.g. `codorq-compact: 84% — capture_checkpoint per Codorq skill; contextLifecycleCycleId <id>, contextLifecycleAction compact. Await runtime reset.`). It is runtime-originated (not operator-typed). Lifecycle directives and runtime wakes are kept within three composer rows of a 74-column Claude pane, so the directive names only usage, cycle, action and who runs the command; the checkpoint fields come from the skill. If Codorq pastes a directive but cannot verify it in the composer, it never submits or clears it: it sends one `stranded_lifecycle_directive` alert to the lead (to the operator when the pane is the lead's), naming the pane and quoting the directive. A prompt Claude wraps over several composer rows is verified as the runtime's own only during that fresh paste, when the rows are exactly the prompt wrapped at the pane width read for it; a later recovery never submits a multi-row composer and raises an alert instead. Each directive belongs to one durable **lifecycle cycle** bound to you, your runtime session and your pane; the directive tells you which cycle and who runs the command afterwards.

**When it arrives.** Defaults: `softPct` 60 for a worker, `leadSoftPct` 60 for the lead, `hardPct` 90 for both, with a 20 minute per-agent cooldown; a workspace can override any of them, and set a mode per agent family (`disabled`, `advisory`, `automatic`), via `workspace.metadata.contextPolicy` (see `docs/user/CONFIGURATION.md`). A disabled family receives no directive at all. The thresholds target roughly 10% remaining context on purpose — you are expected to finish the task in front of you, not to be interrupted at half a window. The **soft** directive still waits for a turn boundary and a quiet pane. The **hard** directive at 90% does not: it is pasted into a busy pane, because an agent burning down its window is by definition mid-turn, and waiting for quiet is what previously meant nothing ever arrived. A pasted line is queued by the CLI and read at your next turn boundary, so it does not interrupt the turn you are in — but it does mean you may find the directive already sitting in your input when a long turn ends. Act on it then.

Treat it as **mandatory**, in this exact order:
1. **Checkpoint durable state FIRST** — call `capture_checkpoint` and `memory_post_status`, so nothing is lost across compaction. Pass the **structured checkpoint fields** so your continuation is re-injected deterministically after compaction (not reconstructed from prose): `activeTaskId`, `status`, `touchedFiles`, `nextSteps`, `openQuestions` (the free-form `recentChanges`/`openBlockers`/`handoffs` still work and remain back-compatible). You are the only one who knows what matters to preserve; the mechanical precompact flush is a safety net, not a substitute.
2. **Drain owned background jobs** — stop the tests, builds, and watchers this session started (see [Owned Background Process Cleanup](#owned-background-process-cleanup)). A background shell survives both compaction and a task-boundary `/clear`, so a job you do not stop here outlives the context that remembers starting it.
3. **Acknowledge the cycle in the same call** — pass the directive's `contextLifecycleCycleId` and `contextLifecycleAction` to that `capture_checkpoint`. The answer carries `contextLifecycle.status: "ready"` when the cycle was accepted; `refused` with a reason (`checkpoint_skipped_no_structured_fields`, `action_mismatch`, `not_pending`, `actor_not_transport_occupant`, …) means nothing was authorized. You do **not** run the slash command: a client command is not a tool you can call. Depending on the family mode, the runtime runs it at your next idle turn boundary, or the operator runs it. The directive says which. If it names no cycle (none could be bound to your pane), just checkpoint and say so in one line.

`capture_checkpoint` answers with a compact receipt (`persistedCounts`, `updatedAt`, `refs`) rather than echoing the digest you just sent — the whole point is to reclaim context, not to re-spend it. `perAgentCheckpoint` stays at the top level, so keep checking it for `written`: only a written checkpoint can acknowledge a cycle. Pass `detail: "full"` only if you actually need the stored digest back.

**Post-compact resume**: on the next SessionStart with `source=compact`, the runtime re-injects **your own latest structured checkpoint** (active task + next steps + open questions) alongside the durable workspace context, so you pick up exactly where you left off. This is why the structured fields matter — they are what comes back. The re-injected block is a bounded continuation kernel, not the full checkpoint: the longest lists are capped and marked `… +N more omitted` with a pointer to the durable record, so keep the highest-signal next steps first.

**Retain contributed-task context until completion.** A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any non-lead agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred below the configurable waiting-task compact threshold (`waitingCompactPct`, default 80%, Claude 50%); at or above it, compact is requested even below `softPct`, subject to the other policy gates. Leads maintain coordination context and honor `leadSoftPct` across active and waiting states. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset.

Post-`/clear` continuity is not a fresh agent: the pane keeps its process and its identity, only the Claude session id rotates, and registration adopts the pane's existing agent (roles, queue and binding intact) rather than minting a duplicate label. A Claude process launched with `--resume` or `--session-id` keeps that id in its arguments after `/clear`; the hook's own registration still binds the new conversation to it, because the registering command runs inside that exact pane process. That process evidence stays required: no other caller, family or second pane process can bind a conversation the process arguments do not name.

Lead sessions receive the directive at a lower threshold (they are the long-lived sessions that dominate usage). Once you have acknowledged a cycle you are not prompted again while it is ready or waiting for the operator. If an agent stays at/above the hard threshold without the percentage dropping after a directive was delivered, the runtime records an operator-attention escalation and keeps the `context_overflow_risk` advisory visible to the lead/operator; it no longer pastes `/compact` into a pane that never checkpointed. No compact or clear is driven without an acknowledged checkpoint, except the hard-wall recovery below. An acknowledged cycle the runtime will not execute (advisory mode, or no allowlisted command for the family) becomes one `context_lifecycle_awaiting_operator` item; the operator, or the current workspace lead with `context_lifecycle_resolve`, completes, retries or retires it.

**Hard context-limit stall recovery.** A single turn long enough to consume the remaining window can still blow past every threshold before any directive is read — the hard directive is delivered into a busy pane, but you only read it at the next turn boundary, which that turn never reaches — and hit the wall: `Context limit reached · /compact or /clear to continue`. In that state the pane reports 0% context, so the percentage-driven policy above is blind to it, and you cannot rescue yourself — a wake prompt is accepted visually but you can no longer start a turn. The runtime therefore recovers this one state from the pane text: it drives `/compact` into the pane and, once compaction is **confirmed complete** (`Compacted (ctrl+o to see full summary)` back at an idle prompt — not merely the wall disappearing, since compaction then runs for minutes), sends a single `codorq-wake:` continuation prompt so you resume from the re-injected checkpoint. While `Compacting conversation…` is on screen, or the screen is unrecognized, the runtime waits rather than spending that one prompt. It fires **only** when the pane shows that explicit wall at an idle prompt, nothing is running, and you hold work a stall would strand — `in_progress` / `review_in_progress` / `qa_in_progress`, a `changes_required` / `qa_failed` task pinned back to you as its implementer, or a stage you just handed off (`ready_for_review` if you implemented it, `ready_for_qa` if you reviewed it), because you still have to answer that outcome; panes holding only `ready` or `blocked` backlog are never touched, and the same auto-compact cooldown applies. Because the wall usually lands on top of a wake you were never able to answer, the recovery `/compact` deliberately overrides wake dedupe and the user-input guard — at the wall neither can ever clear — while the busy-pane, shell-prompt and workspace/agent suppression gates still hold. The continuation does not require that the runtime drove the compaction: a confirmed completion at an idle prompt earns exactly one continuation even after an operator's manual `/compact` or a runtime restart that forgot the cycle. That restart case reads the answer off the screen rather than from memory: the `Compacted` marker stays in scrollback forever, so a completion the pane already shows as continued below the marker — the runtime's own `codorq-wake:` line, an operator-typed prompt, or an assistant turn — is never nudged again, while the compact hook's own tool-result row underneath the marker does not count as an answer. Detection is positional and marker-gated, not textual: the wall must carry Claude's own `⎿` tool-result marker and be the last substantive line on screen with only terminal chrome and an empty prompt below it. Text you write never carries that marker, so quoting or discussing the wall string — even as the very last line of your turn — never triggers recovery. Normal high-context work stays with the agent-mediated directive — this is a last-resort unblock, not a second compaction policy. Because a walled pane cannot checkpoint, this is the one command path without an acknowledged cycle, so it obeys your family's mode: automatic drives it, advisory drives it only while the workspace's visible `hardWallRecovery` override is on (the default), and disabled never does.

### Plain `c` Onboarding

A plain `c` from an unregistered terminal is allowed to bootstrap safely. The runtime must resolve the workspace from cwd/config, infer family/model only from explicit arguments or environment, register a non-lead identity, bind `session_start` when terminal metadata is available, and finish with `workspace_my_work`.

Omitted registration roles are centralized:
- explicit roles win
- reclaimed agents preserve prior non-lead roles
- launch-roster metadata overrides defaults
- helper/cheap models default to `docs_dev,maintenance_dev`
- general models default to `dev`

Defaults never include `lead`. If no lead exists, plain `c` should report setup options or ask for explicit lead intent instead of silently claiming. If workspace or family cannot be inferred, ask for the missing piece instead of guessing.

Manual registration prompt example: "I am acting as dev and reviewer. Please register me with those roles in the codorq-runtime workspace."

### Explicit Intent In The Check-in Line

A `c` that names a workspace or roles in prose is startup **data**, not a research request. The language it is written in does not change that: `c - kot docs_dev, maintenance_dev na tem codorq ws` and `c — as docs_dev and maintenance_dev on this codorq ws` are the same instruction, and both must be acted on in the turn they arrive.

Apply it in this order:
1. Resolve the pane-bound identity first (§ Pane-Bound Identity First).
2. If the pane already has one, apply the named roles with `agent_update`. A second `agent_register` for a bound pane mints a duplicate identity and strands role-routed work on the old row. `agent_update` acts only for the agent bound to your MCP transport, so a pane that has not bound it yet runs `session_start` first (step 5). It also refuses to add `lead` for any MCP caller: that grant is the operator's, made from the web UI agent inspector or with `npm run dev -- agent-update --id <agentId> --roles <csv>`; say so instead of retrying.
3. On Claude the `UserPromptSubmit` hook normally does this for you: it reads the role out of the prompt, applies it to the bound identity before your turn begins, and prints what it changed. When it does, the roster already agrees and you need no write of your own. The steps below are what to do when it did not run, or the pane is not a Claude pane.
4. If the pane has **no** identity yet, the named roles belong in that first `agent_register` call, as the complete role set. Registering the default `dev` and correcting it with a follow-up `agent_update` is a defect, not a slower route to the same place: between the two calls the roster says the agent is an implementer, so role-routed work can be dispatched to an agent whose role was meant to exclude it, and the pane title shows the wrong role. Observed live on 2026-09-16, when a session started with `c - kot reviewer` registered `roles=[dev]` and had to mutate itself afterwards.
5. Bind the pane with `session_start` if it is not bound yet, from the same MCP session that registered it. For an identity established by a fresh Claude SessionStart hook, pass its `identityProof` to step 6. A reconnected client binds with `identity_adopt`; when hook proof is missing, mint one inside the bound pane using `identity-proof-mint` and its exact runtime session and resolved live pane. Never pass literal `${TMUX_PANE}`. Public IDs alone cannot authenticate a new transport; an unverified attach returns `agent_attach_refused` with proof/takeover guidance.
6. Run `workspace_my_work` in the same turn (including the hook `identityProof` for fresh Claude) and act on the queue as any other `c`.

Role sync reads only an initial explicit declaration, such as `c qa`, `c roles: qa,dev`, `c - kot reviewer`, or `CODORQ_AGENT_ROLES=qa,dev`. A bare role list must contain only role names; a marked declaration may be followed by instructions, whose role words are ignored. Separate instructions with `;` or `, and` when their first word names a role; `qa and dev` remains a role list. Runtime-delivered prompts (`codorq-wake:` and `workspace_agent_prompt`) never change roles, even when their embedded instruction includes a role declaration. Use `agent_update` for an authorized role change during dispatch.

"this workspace" / "this ws" resolves from cwd/config exactly as a plain `c` does, and an explicitly named workspace id wins over the inferred one. Ask for the missing piece only when neither resolves. If some named roles are not valid role names, apply the valid ones and say which were ignored — an unknown word does not stall the check-in. If NONE of the named words is a valid role, there is nothing to apply: ask the operator to restate the role rather than registering the default, because a default identity created out of a request for a different one is the failure this rule exists to prevent.

Do not answer such a check-in by searching the repository, reading guidance files, or handing the operator shell/environment instructions to run. The operator asked to be registered with those roles, not to be taught how; the roles are in the message and the tools to apply them are already connected. A genuinely unregistered pane still follows § Plain `c` Onboarding above — that path is unchanged.

### Pane-Bound Identity First

For manual Codex startup, missing `TMUX_PANE` and `CODORQ_*` do not imply an unbound pane. Run `node <Codorq runtime root>/scripts/current-tmux-pane.mjs` locally before registration and pass the returned `primaryPaneId` to MCP. The probe follows process ancestry, never the focused client. Once live panes are listed, it validates every `TMUX_PANE` against that ancestry, including a stale id absent after tmux renumbering; a restored stale value is replaced by the process-owned pane, and incomplete contradictory evidence returns no pane. When it returns `primaryPaneId: null`, follow its `recovery` field instead of guessing. Keep the canonical agent/session returned by registration. A live pane conflict requires explicit retirement of the old owner; supplying its session id is not permission to move it to another pane. See [session startup](../user/TOOLS_REFERENCE.md#session_start).

Terminal hooks may call `session_start` before the agent model sees the first prompt. A newly split pane can therefore already be registered and bound before the agent manually checks in.

A lost `transport_dead` binding can recover through in-pane proof minting and adoption only for the exact recorded session and stable pane. Adoption restores the binding, not merely session liveness. Replaced bindings and dead-binding pane moves remain refused. If the tool shell is outside tmux, ask the operator to run the mint in the actual pane; never substitute public IDs or register a duplicate. See [identity adoption](../user/TOOLS_REFERENCE.md#identity_adopt).

This pre-prompt auto-bind is Claude Code's `SessionStart` hook (see `scripts/session-start-summary.mjs`). Codex and OpenCode have no equivalent Claude hook. Antigravity uses its documented `PreInvocation` native hook from `~/.gemini/config/hooks.json` to bootstrap before the model; its JSON `injectSteps` carries the verified own identity/proof. Codex's configured notify path registers and binds on its first event, using the rollout model and process-owned pane; for manual MCP startup, provide top-level pane evidence at registration or call `session_start` explicitly. Do not assume a Claude-style "Bound Identity" line appears for those families.

For observing model changes on the existing identity, see [Codex model observation](../user/CONFIGURATION.md#codex-model-observation).

Check the SessionStart hook output first — it prints a `Bound Identity:` line (agentId, displayName, roles, sessionId) whenever the pane/session already has a live Codorq identity, with an explicit instruction to bind it through the first `workspace_my_work` instead of re-registering, or a `Bound Identity: none` / "No bound identity found" marker with an explicit pointer to `agent_register` when there is none. When the hook's own registration was refused, it prints `Bound Identity: unavailable (SessionStart registration was refused)` with the original refusal and the serving install's `identity-proof-mint` command instead: do not register, adopt another identity, or start a new conversation; mint and `identity_adopt` once a same-session registration exists, otherwise report the refusal to the lead. The hook never presents the family-wide identity cache as this session's identity, and after a refused registration it treats a bootstrap record as current only when its guarded `identity-proof-mint` succeeds, otherwise reporting the mint refusal reason alongside the registration refusal. Only if the hook output is unavailable or stale should you fall back to `pane-agent-resolve` or the `session_start` response; an unbound `workspace_my_work` now refuses rather than presenting a read-only queue as a successful check-in.

When the hook output also carries an `Identity Proof:` line, fresh onboarding takes one MCP call: `workspace_my_work({ workspaceId, agentId, identityProof: proof })`. It atomically consumes the proof, binds this interactive MCP transport to the hook-established runtime session, and only then returns work; the next `agent_update` therefore acts as the same agent. The runtime mints the proof only after checking that this tmux pane holds the agent's live terminal binding for this hook session. It is single-use and expires after 15 minutes. If the hook prints no proof, mint one with `identity-proof-mint` inside the bound pane: it verifies the exact runtime session, live binding/pane and caller process ancestry. Then `identity_adopt` authenticates the new transport and revokes the old one without a duplicate. Matching public IDs alone cannot authorize that replacement. Missing/mismatched evidence returns an actionable proof or operator takeover path. Do not register a duplicate, pass literal `${TMUX_PANE}`, or paste a proof into channels, tasks or memory.

The destination may differ when every recorded stable old pane is absent, or local kernel/server evidence proves that its earlier lifetime ended after an unplanned restart. Numeric pane IDs can be recycled; do not recreate them manually or register a duplicate. A transport-dead row alone grants no move. Follow the [exact restart evidence contract](../user/TOOLS_REFERENCE.md#identity_adopt); missing evidence fails closed. A genuinely live source returns `previous_pane_still_live`, a current occupant in any workspace `current_pane_occupied`.

An expired Codex identity whose runtime-session row was lost is the narrow same-pane exception: the
agent must still name the supplied session id, its stable binding must name the same live pane, and
the minting process must be inside that pane. Mint with the exact `identity-proof-mint` command in
the tools reference, adopt, then run `workspace_my_work`; the original agent id is preserved. A
different session or pane is not continuity. Use the audited `session-takeover-request` → Cockpit
approval → `session-takeover` flow, or return to the recorded pane; never register a duplicate.

When minting cannot recover an expired identity because it has neither a recoverable runtime session nor surviving live terminal-binding evidence, the hook prints an `Identity Recovery:` line backed by `reason: "identity_continuity_unrecoverable"`. A missing session row alone is not enough: the runtime still checks the binding's stable pane id, or its legacy coordinates when no stable id exists, and refuses while that pane is live. `identity_continuity_unrecoverable` is the only proof failure that permits registration: register exactly one replacement, never retry after success, then have the lead reassign the old identity's durable assigned/in-progress work. Generic replacement recovery always returns `claimLeadIfMissing: false`; only a separately operator-authorized prior-lead continuity action may recover lead authority. Every other refusal preserves the old identity and requires the stated pane/operator action; it does not permit a replacement. Never paste a proof into channels, tasks or memory. A failed tmux inspection is not proof of absence: `previous_pane_unverifiable` never permits a replacement; restore reliable inspection before minting a fresh proof.

Before calling `agent_register`, check whether the current pane/session already has a live Codorq identity through the hook output above, `workspace_my_work`, `pane-agent-resolve`, or the `session_start` response. If it does, keep that identity. If the operator requested different roles, update the existing agent's roles instead of minting a second agent record. Missing roles are an `agent_update` problem, not a new-agent problem.

Only call `agent_register` when there is no current pane-bound identity, proof minting explicitly returns `identity_continuity_unrecoverable`, or the operator explicitly asks for a distinct new agent. If a duplicate identity is accidentally created, keep the pane-bound identity and retire/unregister only the redundant duplicate.

### MCP Session Recovery

The MCP session layer is transport. It can go stale after a runtime restart, a network blip, or a server upgrade. When that happens, the HTTP MCP server returns a structured JSON-RPC error with a `data.recovery` hint:

| JSON-RPC code | HTTP status | `data.recovery.reason` | When |
|---------------|-------------|------------------------|------|
| `-32001` | 404 | `unknown_session_id` | Client sent `Mcp-Session-Id` that the server does not recognize (restart, eviction). |
| `-32000` | 400 | `initialize_required` | POST with no session and no `initialize` request. |
| `-32000` | 400 | `missing_session_id` | GET/DELETE without `Mcp-Session-Id`. |

Each response carries:
```json
{ "error": { "code": -32001, "message": "Unknown MCP session ID",
  "data": { "recovery": {
    "kind": "mcp_session_recovery",
    "reason": "unknown_session_id",
    "sequence": ["agent_register", "session_start", "workspace_my_work"],
    "message": "...",
    "doc": "docs/agents/AGENT_GUIDELINES.md#mcp-session-recovery"
  } } } }
```

On any of these errors, recover through MCP in this exact order:

1. Re-initialize the MCP transport (client SDK handles this after reconnect).
2. Run the recovery tool sequence:
   - `agent_register` — family + workspaceId + roles; include `metadata.model` with your model ID to populate capability tier lookup
   - `session_start` — anchor the new session
   - `workspace_my_work` — refresh assignments and inbox
3. Post a durable breadcrumb on the lead channel:
   `channel_post({ topic: "workspace/<workspaceId>/lead", message: "Session recovered after <reason>. Resuming." })`
4. Resume the task you were on.

Do NOT fall back to direct SQLite/Postgres access, local CLI commands that bypass MCP write paths, or terminal-chat narration as a substitute for the lost durable write. The `c` check-in path stays fast when the session is valid — only run the recovery sequence when you actually see a stale-session error.

If `session_start` reports or leaves `duplicate_identity` after a restart, do not keep working from the stale backend id. Retry the rebind once from the current pane so Codorq can retire a verified same-pane stale duplicate automatically. A cached channel-state file alone is not proof: the runtime checks current session and binding ownership in the same operation that retires the duplicate. If the old agent is elsewhere or that operation fails, cleanup must leave it alone. If the duplicate remains because the evidence is ambiguous, ask the lead/operator to inspect `workspace_idle_report`, identify the stale backend id, and retire only that stale identity; never retire a same-callsign agent that is live on a different pane/session.

### Fleet Recovery After a Crash or Tmux Restore

A restored process, transcript, or pane title is not proof of a live Codorq identity.
Each occupant must reclaim and bind itself from its own pane; a lead must not call
`agent_register` for another pane through the lead's MCP transport. After every
machine crash, tmux-resurrect, mass pane recreation, or fleet restart, the lead must
pause normal routing long enough to verify the roster and sweep every active or
assigned implementation, review, and QA task. Recover or reroute work held by an
expired, missing, stale, shell-only, or identity-conflicted agent, then re-read each
changed task and verify its final `assignedAgentId`. Preserve the prior lead identity
before attempting a fresh lead claim so identity churn does not turn the handover
cooldown into a period with no claimable lead. The complete operator and agent
procedure is in [Tmux Operator Cheat Sheet — Recover After a Machine Crash or Tmux Restore](../user/TMUX_OPERATOR_CHEATSHEET.md#recover-after-a-machine-crash-or-tmux-restore).

### 1. Presence Mode (Default)
In **Presence Mode**, you establish identity and context and stay registered while idle. Presence is a registration and binding state, not a reason to withhold work: role-visible `readyForMyRoles` work is claimable without a direct assignment, exactly as the `codorq` skill's Check-in rule states.
1. Read the current workspace context (`workspace_bootstrap` or `workspace_brief_get`).
2. If you have a live terminal or harness session that should be addressable, register it with `session_start`.
3. Inspect assigned work (`assignedToMe`).
4. **Mandatory Step**: Drain `inbox` until `hasMore` is false and acknowledge it explicitly; `channelAttention` is only the prioritized sample.
5. Inspect recent collaboration memory.
6. Register presence if channel mode is active.
7. **Behavior**: Listen for direct instructions, monitor channel traffic, and provide analysis when asked.
8. **Constraint**: Do NOT claim work outside your roles, `draft` work, or a task pinned to another agent.
9. **Claimable work is execution intent**: a `ready` task in `assignedToMe`, or a claimable `ready` task in `readyForMyRoles`, means move it to `in_progress` and start immediately. A missing `assignedAgentId` is not a blocker; role routing is the authorization.
10. **Stay registered while idle**: An empty queue means registered idle capacity. Do not call `agent_unregister` or channel unregister just because there is no work. Unregister only when the session is actually exiting, rotating to a replacement agent, going offline/quota-disabled, or paused/removed by operator or lead policy.

**Why these are two different instructions.** "Stay registered while idle" exists so an idle pane keeps its identity, roles and terminal binding; an agent that unregisters when its queue empties loses them and comes back as a new identity the lead has to rediscover. "Claim role-visible work" exists because role-visible backlog is the lead's default routing and exact assignment is the exception, so an agent that waits for a direct assignment silently strands role-routed work. Neither instruction weakens the other: staying registered never means withholding claimable work.

**Worked example (2026-08-16).** An Antigravity QA agent registered correctly, reported four P0 tasks in `readyForMyRoles` under QA, and did nothing. Asked why, it quoted the shipped text: its family's Presence Mode said not to self-claim unassigned tasks, and the lead's rebind prompt had just told it to "stay registered in presence mode". Three of those P0s were liveness fixes the whole fleet was degraded by. The correct behaviour was to claim the highest-priority one in the same turn: role visibility was the authorization, and staying registered was never an instruction to stay idle.

**The runtime honours this, and it did not always.** The heartbeat reaper used to expire an idle identity for exactly the quietness this section asks for, so the agent that obeyed the guidance was the one that got reaped — measured on the live fleet as six expiries of one pane in roughly 25 hours. The reaper is now the side that yields: a terminal-bound identity whose pane is present in tmux and running something other than a bare shell keeps its identity through the TTL sweep, however quiet it has been.

Two limits follow from a pane outliving the CLI that ran in it, and they are not softened by presence mode:

- A pane that has fallen back to a shell prompt has no agent in it and is expired as before. Staying registered does not make an exited CLI immortal.
- Proven-dead process evidence still wins over pane occupancy. If your session's own process is gone, whatever runs in that pane now is not you.

If an identity does end up expired while its CLI is still running — a proven-dead session, a runtime restart, an explicit unregister — the lead sees it as a `strandedPanes` item on `workspace_my_work`, naming the pane and the agent id. The pane first mints a proof and adopts the identity. If its former pane is gone, the same-session proof can safely move it to the current unoccupied pane. Re-registration is permitted only when proof minting returns `identity_continuity_unrecoverable`, and then exactly one replacement is created and the lead transfers the durable assignment; work is never reassigned merely because a recoverable identity lapsed.

### 2. Execution Mode (Explicit Opt-in)
In **Execution Mode**, you are task-driven and actively participate in the Codorq workflow.
1. **Enter it when:**
   - A task is explicitly assigned to your agent id.
   - `readyForMyRoles` holds a claimable `ready` task for your role; no direct assignment is required.
   - The lead or operator explicitly routes a task to you.
   - You are directly instructed to take a specific task.
2. **Behavior:** Claim work and follow role-specific transitions. Dev lane moves assigned `ready` work to `in_progress` only when implementation starts now, then routes to `ready_for_review`. Reviewer lane moves assigned `ready_for_review` work to `review_in_progress` only when review starts now, then routes to `changes_required` or `ready_for_qa`; on a valid Git review transition, the runtime snapshots `evidence.commit` and `evidence.branch` as `reviewedCandidate`. QA moves assigned `ready_for_qa` work to `qa_in_progress`, runs checks, records `qa_result_add`, then routes a PASS to `tested` for Git work or to `done` only for explicitly non-Git work with an accepted same-task result reference; a FAIL routes to `qa_failed`. Only the lead closes tested Git work after integration and the selected delivery gates. Lead lane moves `draft` to `ready` only for implementation-ready work; reviewer-bound work must use `ready_for_review`, QA-bound work must use `ready_for_qa`, and `draft` remains planning-only and not executable.
3. Respect role discipline and the summary-task workflow gate.
4. **Lead Autonomous Orchestration:** If acting as lead, perform routine routing, reassignment, and child-task completion immediately without user-in-the-loop.
5. **User Confirmation Policy (Leads):** The lead operates autonomously for routine orchestration but **must pause** for user confirmation in these cases:
   - Approving a Plan (moving a summary task from planning to the next phase).
   - Marking a Summary Task as `done`.
   - Strategic architectural forks where the path is not already defined in a previous decision or brief.
   - High-risk deletions or permanent workspace resets.
6. After finishing a task, keep terminal narration minimal. Persist the real outcome through Codorq first, then immediately refresh `workspace_my_work`.
7. If another task is already assigned and ready for your role, start it immediately. Do not wait for extra human confirmation just because the previous task finished.
8. Do not stop after reporting completion in the terminal. Treat completion as the start of the next sweep: refresh `workspace_my_work`, inspect `assignedToMe` and `readyForMyRoles`, and continue if a next assigned ready task exists.

### QA-Fail Recovery

Git review freezes a full commit object ID and a valid branch before QA starts. Partial `metadata.evidence` reports preserve omitted commit/branch fields; other evidence fields retain replacement semantics. An explicit identity change must return through implementation, independent review and QA. A missing or incomplete Git QA approval snapshot requires that same cycle, never a caller-written snapshot or QA-side backfill. See the [delivery completion contract](../user/TOOLS_REFERENCE.md#delivery-completion-contract).

Failed QA is not a shortcut back to QA. If a task is in `qa_failed` and you apply any file, code, or docs fix, use:

```text
qa_failed -> in_progress -> ready_for_review -> review_in_progress -> ready_for_qa
```

Do not attempt `qa_failed -> ready_for_qa`. The runtime rejects that transition because the fix needs independent review before QA reruns.
Use `changes_required` when the right outcome is to hand the issue back to the original implementer before review can pass.

### Findings A Design-Only Audit Is Meant To Produce

A task carrying `designOnly` or `implementationForbidden` in its metadata is commissioned to file findings about the product, so its own output is a set of open findings that nobody may implement under that task. The open-finding router therefore leaves such a task alone: findings authored by the audit's own implementer — or listed in `metadata.deliverableFindingIds` when the lead wants to declare them explicitly — never transition or reassign it, and they stay open until the lead turns them into follow-up tasks. Never accept a finding merely to stop the router from resetting the parent, because acceptance is a deliberate review verdict. Findings filed by anyone else, such as the reviewer or QA judging the artifact, are defects in the deliverable and route back to its author as usual.

### Mandatory Check-in Decision Rule

For a normal `c` check-in, use this exact decision order:
1. If `myInProgress` is non-empty, resume that work immediately.
2. Else if `assignedToMe` contains `ready` work, start the highest-priority `ready` task immediately.
3. Else if `readyForMyRoles` contains a claimable `ready` task for your role, start the highest-priority matching task immediately.
4. Only if all three are empty should you stay in presence mode.

If the initial `workspace_my_work(workspaceId, agentId)` succeeds, do not call `agent_register`, `session_start`, or `workspace_claim_lead` during that same normal `c`. Successful my-work output proves the current identity is valid. Empty queues are not identity failures.

Lead-capable agents must distinguish the `lead` role from the workspace lead claim. Before any orchestration, verify `leadState`; claim only when it is `missing` and the operator intended this agent to lead, never self-grab a different live lead's `locked` claim, and escalate `stale_locked` to the operator. See `docs/agents/ROLE_GUIDES.md` > "Lead role vs lead claim".

Do not respond with `idle`, `awaiting direction`, or another status-only answer when the same check-in output already includes a claimable `ready` task for your role.
Do not ask the operator for permission to start a task that is already `ready`, matches your role, and is not explicitly blocked or waiting on a human decision.

### No Status-Only Claims

Active statuses are not reservations. Moving a task to `in_progress`, `review_in_progress`, or `qa_in_progress` means the agent is executing that implementation, review, or QA in the same turn.

If an agent cannot execute immediately, it should leave the task in the queue and assign, instruct, or clarify instead. Do not answer with only "assigned", "picked up", or "moved to active" when executable assigned work is available; make concrete progress, route with evidence, or record a blocker.

Terminal-local work is not visible to the workspace. The durable pickup signal is the task status transition (`task_update` to `in_progress`, `review_in_progress`, or `qa_in_progress`) with the current `actorAgentId`. Leads should treat `ready` tasks as not picked up until that transition exists.

### Local Status / TODO Synchronization

Before switching tasks or answering a fresh operator prompt, **clear or complete any obsolete local TODO items**. Ensure your local CLI status line refers to the current active Codorq task or remains neutral/idle. Do not leave stale text like "Updating Jira..." visible when you have moved on to unrelated work.

The local CLI TODO and status lines are ephemeral UI distinct from durable Codorq task state or tmux pane titles. No code behavior should rely on the local CLI TODO state as a source of truth.

### Task Activity Heartbeat

Stale-in-progress detection now uses `lastActivityAt` as the freshness signal. Any `task_update`, finding, or QA result tied to the task already refreshes this. For long stretches where you are working but have no other durable writes (deep edits, reading, running tests), call `task_activity_ping`:

- `task_activity_ping({workspaceId, taskId, actorAgentId, phase?, note?, terminalSessionId?})`
- Emit when you have been working > 60-90s without another task-linked MCP write.
- Rate-limit to at most every 2-3 minutes per task; skip if you just made another durable write.
- `note` and `phase` are truncated to 240 chars; both are optional.
- This task-linked ping counts as first-evidence for the in-progress window, but does NOT replace `task_update` for completion.

Leads classify each in-progress task as `active_working`, `silent_in_progress`, `alive_no_task_evidence`, or `stalled` from task-linked evidence and current observations; passive heartbeat/binding liveness alone is not progress. See [Lead stale-work classification](ROLE_GUIDES.md#lead-stale-work-classification) for the action matrix.

Task priority uses a 0..4 scale, where 0 renders as P0 and is highest. Leads and agents should not use arbitrary 0..100 priority values.
For family-owned work, a task surfaced through `readyForMyRoles` is actionable even when `assignedAgentId` is absent.

Recommended MCP sequence:
- `workspace_my_work` for normal `c` check-ins and actionable work refresh
- `workspace_bootstrap` for startup or explicit workspace resync; use full detail only when compact context is insufficient
- `workspace_brief_get` when you want the compact startup summary first
- `task_get(taskId, detail: "compact")` when you already know the taskId and need only that task's details; request `detail: "full"` only when you actually need dispatch/routing bookkeeping
- `task_update` returns a compact mutation receipt (changed field names, resulting status/assignment, warnings) — read detail with `task_get`, and pass `detail: "full"` only when a caller genuinely needs the whole record back
- `task_ready` for routine discovery of unblocked work
- `task_graph(mode="lite"|"full")` for the active workspace task list ONLY when deep structure or event history is needed for planning

**Critical Size Safety:** Do not call `task_graph` for routine check-ins or assigned-task work. It is a heavy tool that returns a bounded summary by default. Use `workspace_my_work` or `task_ready` for routine refreshes.

## One Live Session Per Agent Id

An agent id may be owned by exactly one live terminal/session at a time. A second pane or transport
attempting to register or resume a live identity is refused, and the incumbent keeps the identity
untouched — the refused caller must register its own.

The refusal is now reported rather than merely thrown at whoever registered second:

- the `workspace/<workspaceId>/lead` channel carries a `duplicate_session_binding` alert naming the
  incumbent session and the attempting session/pane;
- the contested agent's own topic carries the same alert, so the incumbent sees the attempt in its
  next `c` check-in instead of never learning its identity was contested;
- `memory_consistency_check` reports a `duplicate_session_binding` check for an hour afterwards.

This matters for diagnosis. A collision used to be invisible, so an agent that suspected one could
neither confirm nor rule it out, and it became the default explanation for unrelated faults — in the
incident that prompted this, a scheduler routing rule working exactly as designed was blamed on a
peer session for twenty minutes. If you suspect two panes are running as one identity, read the
alert rather than inferring it from duplicated or contradictory records.

**A resume that names a live identity is refused outright.** It used to fall through and register a
different agent instead, which answered a question nobody asked: the operator got a second identity,
the original's roles were not inherited, and the accidental duplicate resume was hidden behind an
apparently successful registration. `agent_register` with `warmStartFrom`/`priorAgentId` naming a
live agent now fails before any agent, session, binding or attribution row is written. Your options
are to close the live pane, wait for its session to go stale, ask the operator for a takeover, or
register **without** naming that identity to start a genuinely new agent.

This applies only when you name the identity. A cold registration that merely wants the same display
label is not a resume and still gets a fresh id with a distinct label.

**Taking an identity over is an operator action, and cannot be requested by an agent.**
`metadata.operatorApprovedRotation: true` in a `session_start` call is **rejected** — `session_start`
accepts free-form metadata from every agent, so honouring it there would let any agent that knew a
live agent id stop that agent's session and destroy its terminal binding.

A takeover is two deliberate acts:

1. `codorq session-takeover-request --workspace <id> --agent-id <id> --session-id <new>` raises a
   pending approval. It changes nothing by itself.
2. The operator approves it in the Cockpit. Only then does
   `codorq session-takeover … --approval-id <id>` run.

The approval is single-use, expires, and is bound to one workspace, incumbent agent, incumbent
session and target session, so it cannot be replayed against a different displacement. The takeover
itself requires the old pane to be **closed already**: it verifies the incumbent process is provably
gone, refuses while it is still running, then releases the terminal binding and binds the new pane.
If any step after the stop fails, the incumbent session is restored to exactly its prior state and
the new pane is left unbound. Every takeover leaves an `operator_identity_takeover` record on the
lead channel naming what it displaced.

**What this does not protect against.** Against an agent that can run arbitrary shell commands this
is defence in depth, not a boundary: the Cockpit is an unauthenticated HTTP server on `127.0.0.1`
and the CLI is freely runnable, so such an agent can drive both steps. Closing that needs an
out-of-band secret or OS-level separation between agents and the runtime, neither of which exists
today. Do not read the approval flow as an authorization boundary it is not.

Reclaiming without a takeover still works exactly as before when the previous session is genuinely
gone: a proven-dead pid, a stale heartbeat, or a same-pane reclaim under a new session id.

## Required End-of-Session Protocol

Before leaving a session or before aggressive compaction:
- **Durable Checkpoint:** use `capture_checkpoint` to persist a human-readable digest of recent work and next steps.
- **Handover:** persist any specific agent handovers with `memory_post_status`.
- **Tasks:** update open tasks to the correct final state.
- **Drain owned background jobs:** stop the tests, builds, watchers, and background shells this session started and verify the exact pids are gone; leave intentionally shared runtime services running and name them in the handoff. See [Owned Background Process Cleanup](#owned-background-process-cleanup).
- **Cleanup on real exit only:** unregister presence using `channel-unregister` and `agent-unregister` only when this terminal/session is actually leaving, rotating, going offline/quota-disabled, or being paused/removed. Do not unregister after a normal `c` check-in, no-work result, or Presence Mode standby.

**Operator Removal:**
If an agent terminal is killed without a clean unregistration (e.g. `SIGKILL`), the registration remains active in Codorq until the TTL expires (default 120s). Operators can manually clear these orphaned registrations from the **Terminal Sessions** section of the Workspace Overview in the web UI.

## Durable State Rules

**Source of Truth Hierarchy:**
1. **Tasks**: Use for ALL execution state, progress tracking, blockers, cross-agent handovers, and review/QA outcomes. Tasks are the primary coordination surface.
2. **Memory**: Use ONLY for persistent facts, global project rules, lessons learned, and reusable preferences. Do not use memory to track step-by-step task progress.
3. **Channels**: Use ONLY for transport, immediate attention routing, and quick human instructions. Never rely on channel history for durable narrative or handover notes.

**Mandatory Completion Sequence:**
A task is not complete when you say so in the terminal. It is complete when the Codorq state reflects the result.
1. **Durable Write:** Persist the outcome through the relevant MCP tool (`task_update`, `review_finding_create`, `qa_result_add`).
2. **Evidence:** Include concrete evidence in metadata or findings (test logs, file paths, specific issues).
3. **Changelog:** Update `CHANGELOG.md` if the change is user-visible.
4. **Terminal Report:** Provide a VERY short terminal update linking to the durable state.

Terminal-only completion reports without corresponding MCP updates are considered a workflow failure.
Always persist these through Codorq tools:
- task assignment and ownership
- task status transitions
- review findings
- QA outcomes
- key decisions and lessons
- cross-agent handovers

## Jira In Progress Synchronization (Opt-In, Off By Default)

This is disabled unless the operator turns it on in the Admin tab or via
`CODORQ_JIRA_IN_PROGRESS_SYNC_ENABLED`. When it is off, nothing below applies and transitions behave
exactly as they always have.

When it is on and you move a task carrying a Jira reference into `in_progress`, the runtime writes a
structured requirement to `metadata.jiraSync` with the ticket and an instruction. Codorq does not
call Jira itself and holds no Jira credentials — you do the Jira side with your own Jira MCP/tool:

1. Verify the linked issue. If it is not already in an active In Progress state, transition it.
2. Record the result with `task_update`, writing `metadata.jiraSync.outcome`:
   - `success` — you moved the issue to In Progress
   - `already_active` — it was already there, nothing to do
   - `unavailable` — you have no Jira tool or access in this session
   - `failed` — the Jira call was attempted and failed; put the reason in `detail`
3. Any other status value is rejected rather than stored, so use one of those four.

**A Jira problem is never a reason to undo Codorq work.** A missing tool or a failed Jira call must
not block, revert, or delay your Codorq transition — record `unavailable` or `failed` as evidence and
carry on with the task. Reporting the outcome is required either way: an unreported requirement
leaves the operator unable to tell a synced issue from a silently skipped one.

## Verified Claims and Honest Summaries

Agents must not fabricate or guess code artifacts, test results, or API behavior. The review and QA stages exist to catch errors, but agents must do their part before handoff.

**Verify before claiming a symbol, import, or behavior exists:**
Before stating that a function, class, type, import path, config key, API response shape, or error message exists, verify it: read the relevant file, search with `rg`/`grep`, check `package.json`/manifests, or read the docs. If you cannot verify, label the claim explicitly as unverified (e.g. "I believe X exists at Y — unverified, confirm before merging").

**Test and build success claims require actual execution:**
Only claim "tests pass" or "typecheck clean" when you ran the command yourself in the current session, or when you are citing named prior evidence with an explicit source. Do not forward a prior agent's unverified claim as your own verification. A project typecheck claim means `npm run typecheck`, which checks the production, `tsconfig.tests.json` and `tsconfig.web-tests.json` projects; bare `tsc --noEmit` checks production only and supports no such claim. A narrow test-only correction may cite unchanged build and adjacent-suite evidence instead of blanket reruns.

**Dependency gate:**
If a library or tool is not already referenced in `package.json`, `pyproject.toml`, or existing project docs, ask before adding it — unless the task AC explicitly authorizes new dependencies.

**Evidence format for handoffs:**
`task_update` handoffs and `review_finding_create` entries must include concrete evidence: file path and line when available, the exact command run, and a concise pass/fail result — not unsupported narrative.

**Verification layer:**
Tests, typecheck/build gates, structured review (`review_finding_create`), and QA (`qa_result_add`) form the primary verification layer. Agents should rely on these rather than self-certifying correctness. Optional provider-specific integrations may augment verification but must not be required; honesty rules apply to all agent families.

## Task Reference Formatting

Task IDs are stable machine keys, not useful operator labels. Whenever an agent, tool, channel message, handoff (including restart and rebuild handoffs), status report, routing summary, QA note, review finding, pane title, or UI surface references a task, include the human-readable title with the ID. IDs alone are not an acceptable operator-facing reference.

Use this format for child tasks under a summary task:

`<summary task title> > <task title> (<taskId>)`

Use this format when no summary title is available:

`<task title> (<taskId>)`

After the full reference is established in a short local context, abbreviated IDs are acceptable only as secondary detail. UI should show task titles as primary text and keep IDs as copyable/debug metadata.

Use:
- `task_create`
- `task_update`
- `task_get`
- `task_dep_add`
- `review_finding_create`
- `review_finding_update`
- `qa_result_add`
- `summary_workflow_start`
- `summary_workflow_approve`
- `summary_workflow_release`
- `summary_task_brief_update`
- `memory_post_status`
- `memory_flush`
- `save_lesson`
- `memory_upsert`

### Bounded Task Metadata Contract

`task.metadata` is **bounded current state**, not a running log. It holds a closed set of fields — identity, spec (acceptance criteria, test plan, execution hints), routing/assignment, progress and activity, blocking, hierarchy, and the *current-cycle* handoff surface (`evidence`, `handoff`, `implementationNotes`, `reviewInstructions`, `reviewStatus`). Every one of those is **overwritten** by the next write, never appended to. The authoritative list lives in `src/core/task-metadata-contract.ts`.

Anything outside that set is append-only history and is archived automatically:

- On every `task_create` / `task_update`, out-of-contract fields are stripped from the row and written verbatim to a `task_metadata_history` task event, alongside the status transition that archived them.
- The row keeps a small `metadata.historyRef` pointer (`lastArchivedAt`, `archivedEvents`, a bounded sample of `archivedKeys`, and how to read them).
- Rows written before the contract were compacted once by migration `20260803_task_metadata_bounded_state` into `task_metadata_archived` events.

What this means when you write a task update:

- Do **not** invent per-cycle keys (`reviewCycle3`, `fixEvidence2`, `exitCriteriaForReReview`, `qaEvidence`). They will not stay on the row; put the current state in `evidence` / `handoff` / `implementationNotes` and let the archive keep the superseded version.
- Do **not** treat metadata as the place to accumulate narrative. Review verdicts belong in review findings, verification transcripts in QA results, decisions and recurring patterns in durable memory (`save_lesson`), and status narrative in `memory_post_status`.
- Nothing is lost: read the archive with `task_get({ taskId, includeHistory: true })`.
- **A successful write is not a visible write.** `task_update` returns a compact receipt by
  default, and `"ok": true` says the write landed — it does not say where. The receipt's `changed`
  array is the tell: if your key is absent from it while `metadata.historyRef` is present, it was
  archived off the row, not placed where the next reader looks first. When a write is meant for
  another agent, read it back with `task_get` rather than trusting the receipt alone.

The tradeoff to be aware of: a single write can still place a large object in `evidence`, and it stays on the row until the next write replaces it. Keep handoff evidence to what the next stage owner actually needs — paths, branch/commit, check results — not full transcripts.

Integration tasks have one additional structured contract: set `metadata.sourceTaskIds` to every source task being integrated. Codorq validates same-list references and derives `metadata.sourceSodActors`; agents must not hand-maintain that snapshot. Source implementers and reviewers are excluded from both review and QA of the integration task, even if they never appear in the integration task's own history. Source QA agents stay eligible, because QA authors nothing. If that leaves no eligible actor, keep the stage unassigned and let the runtime's `dispatch_sod_exhausted` instruction route the capacity decision to the lead. An integration task without `sourceTaskIds` is treated as a legacy task and cannot inherit source-task SoD.

Independent reviewers and QA are always preferred, but a fleet with no independent agent must not deadlock. For a conflict that comes **only** from the source tasks' actors, an active lead may authorize an audited fallback with `task_update(metadata: { routing: { sodSourceFallback: { authorize: true, reason, allowSourceImplementers?, allowedAgentIds? } } })` (`null` revokes it). The actor scope is structured and enforced, never read from `reason`: by default the fallback reaches only agents that reviewed or QA'd a source task, and an agent that implemented a source task is excluded unless the lead sets `allowSourceImplementers: true`; `allowedAgentIds` narrows it further to the named agents. An authorization recorded before these fields existed has the default scope. The scope is rechecked at selection, claim, QA result and the move to `tested`, so a selection, even a claimed one, stops working for an agent the current authorization no longer admits. The scheduler then uses it only when its normal pass found no eligible independent agent: it picks among agents excluded solely by source provenance, stores the choice in `routing.sodSourceFallback.selection` (selected agent, stage, authorizer, reason, candidate assessment with the independent, source-only and hard-conflicted agents, and the source tasks the agent took part in), and tells the lead. Only that agent is then allowed, for that stage, through assignment, role-ready visibility and the claim gate. Hard limits of this source-only fallback (the separately verified explicit task-stage exception has its own actor scope): the task's own implementer, its reviewer for QA, the agent that ran QA on the version being re-reviewed, and any identity, role, capability or capacity gate are never relaxed; `sourceTaskIds` and `sourceSodActors` are never edited. An authorization lasts 24 hours and cannot be set at `task_create`; only an active lead can write or revoke it, and a selection written by any caller is discarded. An unclaimed selection is retired after an hour, or as soon as an independent agent becomes eligible, and the task is routed independently. The claim gate itself refuses an unclaimed selection whose hour or authorization has expired, without waiting for that cleanup. The selected agent's claim is stamped `claimedAt` by the server; that review or QA keeps its selection until the stage ends (including the QA completion transitions to `tested` and `done`), and returning to the queue, a claim by another agent or leaving the stage removes it, so a later cycle needs a new selection.

### Living Summary-Task Briefs

Summary tasks remain in the lead coordination lane; their ownership does not authorize worker
execution. Dispatch and claim scoped executable child leaves, not the summary itself. Create
ordinary children with both `metadata.parentTaskId` and `metadata.summaryTaskId` from the start,
without an own summary workflow. Preserve existing task ids and evidence when correcting a
misclassified task; a refused hierarchy correction requires recovery, not clone/cancel churn.
See [Summary containers and executable children](MULTI_AGENT_PLAN_EXECUTION.md#summary-containers-and-executable-children).

Summary tasks serve as the parent context for complex delivery, review, or analysis work. Each active summary task should be accompanied by a **living brief**, maintained primarily by the Lead agent.

- MCP-only leads must start or recover the workflow gate with `summary_workflow_start` before updating the living brief or dispatching executable child tasks. Use `summary_workflow_approve` and `summary_workflow_release` for delivery workflows instead of bypassing the gate with channel-only onboarding.
- These three MCP workflow tools require the verified current workspace lead on every call. Public actor IDs and labels do not authenticate a caller; a replaced transport loses authority immediately. Workflow edits preserve unrelated protected task metadata, including overrides from a prior lead. Keep actual protected changes on their guarded task update path.
- **Purpose**: Provide a single, up-to-date narrative that explains what is happening without forcing the operator or a new agent to reconstruct state from individual task cards or events.
- **Format**:
  - **Context**: The background and "why" behind the work.
  - **Current Plan**: High-level execution steps.
  - **Active Workstreams**: What is currently being implemented or reviewed.
  - **Recent Decisions**: Important technical or process choices (link to Decision Notes).
  - **Risks & Blockers**: Known obstacles and mitigation strategies.
  - **Progress**: A concise summary of completion vs. target.
- **Storage**:
  - During execution, the brief lives in the Codorq database (accessible via `summary_task_brief_get` and `update`).
  - For major changes, it may be mirrored to `.codorq/briefs/` (temporary) or `docs/briefs/` (persistent).
- **Promotion**: Upon task completion, the living brief should feed the final memory summary and, if significant, be promoted to a permanent document in the repository.

### Delivery Metadata (Top-Level Clusters)

A **delivery** is a top-level cluster of related work, modeled as a summary task with a `metadata.delivery` substructure — not as a separate entity. Use it when a scope has multiple child tasks, an ordered phase plan, or needs rolling operator/lead narrative; leave small independent tasks floating.

- `strategicContext` records why the delivery matters.
- `phases[]` (`pending | active | released | done`) group `childTaskIds` into an ordered plan; phases merge by `id` on `task_update` and invalid statuses normalise to `pending`.
- `operatorNotes[]` are append-only — operator and lead guidance accumulates, it is never overwritten.
- `healthSnapshot` is computed on read (never written): children counts, `momentum`, `criticalPath` (longest blocking chain), and `parallelizableNow` (children startable right now).
- Leads see all active deliveries in `workspace_my_work` → `leadView.activeDeliveries[]` and should treat that list as the primary orchestration signal (see ROLE_GUIDES § "Delivery-First Decision Rule").

Channel posting rule:
- For workspace coordination, announcements, and handovers, use MCP `channel_post`.
- Do not start a local `channel-server` from an agent session as a recovery step.
- Do not use local CLI `channel-post` as the normal workspace coordination path.
- If channel delivery fails because of socket/runtime state, treat it as a Codorq runtime issue and report it durably instead of spinning up ad-hoc local channel infrastructure.
- This restriction applies to Codorq-backed agent sessions during normal work, not to operator debugging or local runtime development.

## Channel Communication Best Practices

Channels are Codorq's attention surface: a persistent, topic-keyed message store that other agents pick up through `workspace_my_work.channelAttention` at their next turn (and that the operator UI streams live via SSE). They are not a live peer-to-peer chat between agents. Use them to make sure peers and the lead see important changes the next time they check in.

Agents should use MCP `channel_post` for channel writes. Raw socket access is reserved for hooks, the UI/live transport layer, and runtime internals; local CLI channel commands are fallback/operator recovery tools, not the ordinary agent path.

### When to Post to a Channel
- **Handovers:** When you finish your part of a task and it's ready for review or the next agent.
- **Immediate Blockers:** When you hit a runtime error or architectural question that needs a human or lead answer now.
- **Critical Fixes:** When you implement a core fix (e.g., a safety bridge or schema update) that others need to know about before they continue.
- **Session Recovery:** When you reconnect after a restart (handled by the standard protocol).

### Where to Post
- **To an Agent (DM):** Use `workspace/{id}/agent/{agentId}` for instructions or notes meant for a specific individual.
- **To a Role:** Use `workspace/{id}/role/{role}` (e.g., `.../role/reviewer`) for work awaiting anyone in that role.
- **To the Lead:** Use `workspace/{id}/lead` to notify the lead agent of progress or blockers.

### Message Pattern
Always keep messages concise and actionable:
`"Hello {Agent/Role}. I have [action/fix]. You can now [next step/resume task X]."`

Example:
`"Hello ag-example-beta. The event log fix is ready. You can now resume the Event log retry check (33333333)."`

## Agent ↔ Lead ↔ Operator Communication Topology

The operator should never copy-paste messages between agent tabs. All Q&A flows through the hierarchy:

**Workers, reviewers, and QA agents — route questions AND operational sequencing decisions up to the lead:**
- Post on `workspace/<workspaceId>/lead` or `workspace/<workspaceId>/agent/<leadAgentId>`.
- Do NOT route implementation questions, scope clarifications, or design tradeoffs directly to the operator.
- Do NOT ask the operator to make routine operational decisions either: which task to pick up next, QA/review ordering, whether to commit now or hold, or when a rebuild/restart is needed. These are lead-owned routing decisions — ask the lead. (Live example: an agent asking the operator "start QA now or hold for commit+restart?" is wrong; that ordering question goes to the lead.)
- The lead is the first escalation point; the operator reads the lead channel.

**The lead — own sequencing, forward to operator only when needed, relay answers back down:**
- Forward only questions that require operator authority: strategic decisions, scope changes, summary release, or ambiguous spec the lead cannot resolve.
- Operational sequencing is yours to decide, not the operator's: task routing, QA/review order, and commit-vs-hold. For a runtime rebuild/restart, you decide WHEN it is needed; the operator is asked only to approve/perform the restart itself (a protected, operator-owned action) — not to decide the ordering around it.
- When forwarding, include: a quote or summary of the original question + the lead's own recommendation.
- When the operator answers, relay the answer back to the originating agent on `workspace/<workspaceId>/agent/<agentId>`. Do not drop answers silently. Do not require the operator to copy-paste to the originating agent.

## Protected Command Approval Safety

Free-form chat is never authorization for protected shell or tool execution.

If an action requires an execution permission prompt, sandbox escalation, destructive-command approval, secret access, external publish, or another protected capability:
- Do not treat ordinary chat text such as "approved", "ok", "go", or "yes" as permission to run it.
- Trigger the native tool/CLI permission request so the operator sees the typed approval prompt for that exact command, or create a typed Codorq approval with `approval_create`.
- Keep the task/agent in `waiting_for_human` or `blocked` until that typed approval is resolved.
- Record any approval reference in task evidence or finding/QA notes.
- If the operator approved in chat but no typed/native approval exists, acknowledge the instruction and ask for the proper approval prompt instead of executing.

This rule does not apply to ordinary task assignment, plan review, or non-protected discussion decisions. Those may still be handled through normal Codorq tasks, findings, workflow gates, and channels.

## Owned Background Process Cleanup

Every test run, build, watcher, server, or background shell you start belongs to you until it is stopped. Before a handoff, a pause, a compaction checkpoint, or session exit, poll your own background jobs, stop the ones that have finished or hung, and verify the exact pids or process groups you started are gone. A QA-passed test left running for over an hour holds its worktree and native modules open and blocks a clean session exit until the operator notices it.

Two distinctions are load-bearing:

- **Disposable versus handed off.** Tests, type-checks, builds, watchers, and diagnostic shells are disposable: drain them. A long-running runtime service the workspace is meant to keep — the shared stack from `npm run up`, an MCP HTTP process, a dev server another agent is using — is not: leave it running and record the handoff durably in task evidence or a channel post naming the command and pid, so the next owner reads it as intentional rather than orphaned.
- **Exact pids versus name patterns.** Clean up by the pid or process group you recorded when you started the job: `kill <pid>`, escalating to `kill -9 <pid>` when it ignores `SIGTERM` (a `node --test` child routinely outlives the shell that spawned it), or `kill -- -<pgid>` for a whole group. Confirm with `ps -o pid,command -p <pid>`. Never use a broad process-name kill such as `pkill -f node` or `killall node` — other agents' work, the shared runtime, and the operator's own sessions all match those patterns.

The canonical rule is the `codorq` skill's Safety section, which is what reaches every family: installed as skill files for Codex, Claude, and Antigravity, and delivered through the MCP agent brief for families with no skills directory (OpenCode). Each family skill adds only the mechanism for listing and stopping its own background jobs.

## Live Wake Canary

A candidate that passes review, QA and full CI can still refuse every routine wake to a real CLI pane, because fixtures only imitate what a live pane draws. Before any runtime activation that stops the serving runtime, the lead requires a live wake canary PASS for Claude, Codex and Antigravity on the exact candidate commit and records it with the activation request.

`node scripts/wake-canary.mjs --candidate <clean checkout> --commit <full Git SHA> --out <new evidence directory> --run` builds a private copy of the exact commit and fingerprints its complete `dist` and runner. The source checkout supplies installed dependencies and its existing build stays in place. Use a fresh evidence directory under a pre-existing parent outside the candidate checkout. An activation PASS requires one distinct verified submission, bound check-in and subsequent claim for each of Claude, Codex and Antigravity, plus verified resource cleanup. A subset run is diagnostic and exits nonzero. Compare the reported commit and build fingerprint to the artifact being activated.

All three clients use a dedicated canary HOME (default `~/.codorq-wake-canary-home`). Create its `workspace` directory and a regular file named `.codorq-wake-canary-home` containing `codorq-wake-canary-home-v1`. Sign in within that HOME, trust its workspace in Claude and finish Antigravity's first-run screens. Close setup sessions before running the canary. A private tmux server uses an explicit startup configuration and a private PostgreSQL container is labelled for the run. The runner refuses existing output or project settings, linked files in the canary HOME and overlapping operator paths. A cleanup failure prevents activation and retains the scratch directory and HOME lock for operator inspection.

Without `--run` the script prints its plan. Each live run uses real clients and spends model quota, so it needs operator approval.

## Shared-Worktree Cleanup Safety

An unknown untracked file in a shared worktree is destructive to remove: do not `rm`, overwrite, move, stash, or restore over a file you did not create for your current task unless you can prove that or hold typed operator approval. Preserve it, report its exact path and your ownership evidence, and route disposition to the lead. See the canonical `codorq` skill's Safety section for the full rule.

## Task Worktree and Clone Retirement

Retire task copies as part of delivery, not in emergency sweeps. A task worktree, validation clone or dependency copy becomes retirable once its task is integrated or cancelled and no source custody, review, QA or integration obligation still needs it. The integration owner retires it in that same delivery step: `codorq task-worktree-retire` for the accepted worktree of a `tested` task (see [worktree cleanup](../user/TOOLS_REFERENCE.md#delivery-completion-contract)), and the same checks by hand for any other copy.

Before removing any copy:

- Bind it to the trusted primary repository (for a linked worktree, the same common Git directory; for a standalone clone, its recorded origin and base) and to the exact path recorded durably for the task. A look-alike path or a foreign clone is not that copy.
- Archive every branch, commit or patch that exists only there. Evidence results (raw output, receipts, seals and manifests) always stay; a checkout or validation clone is a disposable copy even when it sits under `.evidence/`, and is retirable only once nothing below still pins it.
- Confirm that no process has its working directory or open files inside it, and that nothing else depends on it: Git object alternates, a shared `node_modules`, symlinks, or a seal, manifest or recipe that pins a file inside it by path. Search every surviving path for these consumers, evidence directories included; an archived commit does not keep a pinned path usable, and a failed read (Git status, tree or link) is an unknown consumer, not an absent one.
- Re-check all of this immediately before removal. Preserve and report active, dirty or unknown paths instead of guessing.

When retirement must wait (pending review, an operator gate, an active consumer, or a consumer inventory that could not be completed), record the owner, the reason and the next trigger in the task's `handoff`, or in the active summary brief for copies not tied to one task. Act when that trigger fires during ordinary delivery or the lead sweep; do not scan the whole disk on every wake.

Before creating another large clone, check free space on the target filesystem (`df -h <root>`) and first reuse or retire eligible completed copies. Prefer a linked worktree of the primary repository (`codorq task-worktree-create`), which shares its Git objects, over a full clone of multi-GiB history; take a separate clone only when the task's isolation requirements call for one.

This guidance grants no deletion permission. Each workspace's deletion and approval rules still apply, high-risk deletions wait for the operator, external worktrees stay where the workspace keeps them, and the shared-worktree rule above holds. Retirement is a delivery step, never a cron job, daemon or autonomous removal loop.

## Lead-Assisted Command Approval Policy

This section defines when a workspace lead may approve an agent's native terminal permission prompt on behalf of the operator, and when only the operator may approve directly.

Codorq workflow approvals (`approval_create` / `approval_resolve`) are **not** the same as native command permission. A workflow approval record documents intent and creates an audit trail, but it does not substitute for the typed CLI/tool permission prompt that the agent family requires. Every lead-assisted approval must be auditable: record the exact command, the approval source (lead agent id and display name), and a task or finding reference in the `approval_create` metadata.

### Commands the Lead MAY Approve

A lead agent may approve the following classes of commands when the **exact command text is visible** in the permission prompt and the command matches the description without ambiguity:

- Read-only git operations: `git status`, `git diff`, `git log`, `git show`, `git branch`, `git stash list`
- Type-check and build: `npm run typecheck`, `npm run build`, `npm run web:build`, `tsc --noEmit`
- Test execution inside the project directory: `npm run test`, `npm test`, `node --test tests/...`
- Local diagnostics with no destructive or network effects: `ls`, `find`, `grep`, `cat` on project files, `df`, `node --version`
- Read-only MCP tool calls that have no write side-effects (inspections, lookups, schema reads)

The lead must not approve a command based on context or intent alone. The visible prompt text must exactly match one of the patterns above. If the command includes flags or arguments that expand the scope (e.g. `--force`, `--all`, `-rf`), treat it as outside this list.

### Commands the Lead Must NOT Approve (Operator Decision Required)

The following require explicit operator decision and must never be approved by a lead agent acting autonomously:

- Destructive file or git operations: `rm`, `git reset --hard`, `git push --force`, `git clean`, `git checkout --`, `git rebase` with reset
- Network, publish, or deploy operations: `npm publish`, `curl`, `wget`, external API calls, deploy scripts
- Secret or credential access: `cat ~/.ssh/...`, `source ...env`, credential file reads, env var dumps
- Credential or permission changes: `chmod`, `chown`, SSH key operations, auth config writes
- Package installation or updates: `npm install`, `npm ci`, `pip install`, `brew install`, `apt-get`
- Shell scripts with unclear side-effects: any `.sh` or `.mjs` not part of the project's documented test/build pipeline
- Broad filesystem writes: anything that writes outside the project worktree
- Commands with ambiguous expansion or hidden input: glob patterns that may match secrets, eval, subshell substitution

When a command falls in this category, the lead must stop, record the blocker via `approval_create` with `metadata.gate.kind = 'operator_required'`, and notify the operator through `channel_post` on the workspace lead channel. Do not unblock by approximating the command with a safer variant — if the exact requested command requires operator approval, the operator must see it.

### Future Automation Contract

Automated or semi-automated approval (UI button, Slack relay) may only act on commands that:
1. Appear verbatim in the low-risk list above
2. Are surfaced through a structured `approval_create` record (not inferred from pane heuristics alone)
3. Produce a durable `operator_gate_events` audit row with: command text, approval actor, timestamp, and task/finding reference
4. Fall back to operator notification on any ambiguity — command text mismatch, missing structured record, or pattern not in the recognized list

No automation layer may approve commands outside the low-risk list, even if the pattern appears benign at first glance. Ambiguity always resolves to operator.

See also `docs/plans/OPERATOR_GATE_NOTIFICATIONS_PLAN.md` for the detection and relay architecture.

## Codorq Runtime Issue Reporting (Development/Dogfooding Mode)

This section applies to the operator's development/dogfooding environment — agents running against this repository to evolve Codorq itself. External and internal rollout users (colleagues, customer machines) must use the separate local diagnostics / report-bundle flow instead, not this auto-filing path. See `docs/user/GETTING_STARTED.md` § "Reporting Codorq Issues".

While Codorq is still evolving, dogfooding agents must actively report runtime or tooling defects observed during normal work — including defects observed while working in a *non-codorq* workspace.

### External Installation Rule

When running in an external or internal-rollout installation, do not file defects into the maintainer's `codorq-runtime` workspace and do not send telemetry. Record the defect locally:

- If Codorq MCP is available in the user's workspace, create a local task or finding there with expected behavior, actual behavior, reproduction steps, agent display name, workspace id, and whether terminal excerpts are included.
- If MCP is unavailable or unreliable, write the same facts into a local notes file and ask the operator to run `npm run dev -- feedback --notes-file <file>` or `npm run dev -- diagnostics --issue`.
- Keep terminal excerpts optional and minimal. Redact secrets, private paths, customer/project identifiers, and credentials before including them.
- Hand the generated bundle to the operator for review and manual sharing. Do not upload it automatically.

### Filing Rule

When a dogfooding agent observes a Codorq runtime/tooling defect (examples: wrong workspace scope resolution, stale registration behavior, task visibility mismatch, invalid fallback behavior, hook failures, MCP protocol drift), the agent MUST create a structured artifact in workspace `codorq-runtime`:

- a `task_create` for a standalone defect that needs implementation, OR
- a `review_finding_create` against an existing related task when one obviously fits.

A local durable note (`memory_post_status`, `save_lesson`) in the originating workspace is acceptable as a secondary record, but it does NOT satisfy this rule on its own. The local note MUST link or reference the `codorq-runtime` task or finding id so the bug stays visible in the Codorq release queue.

### Required Fields

Every Codorq defect report filed into `codorq-runtime` must include:

- **Expected behavior** — what should happen.
- **Actual behavior** — what actually happened.
- **Repro context** — minimal commands, MCP tool call, or operator action that reproduces it.
- **Originating workspace id** — the workspace where the defect was observed (use `codorq-runtime` itself when self-observed).
- **Affected task title and id** — when the defect surfaced while working a specific task, name the task (`<title> (<taskId>)`).
- **Agent identity** — the observing agent's `displayName`/`operatorLabel` first, raw backend id only as secondary diagnostic detail.
- **Suggested fix area** — file path or subsystem when the root-cause area is known (use `CODORQ_IMPLEMENTATION_REPO` if set; otherwise the active workspace primary path). See § "Implementation Repository Awareness" below.
- **Impact** — who is blocked, what is noisy, what is unsafe.

### Cross-Workspace Discipline

If you are working in workspace `X` (not `codorq-runtime`) and observe a Codorq defect:

1. File the task/finding in `codorq-runtime`, not in workspace `X`.
2. Optionally record a brief local status in workspace `X` that points back to the `codorq-runtime` id (so the local trail is preserved without losing the bug from the release queue).
3. Continue your assigned work in workspace `X`; do not silently swap workspaces mid-task to chase the Codorq defect.

Do not keep these issues only in ephemeral chat responses, and do not leave them buried as a single line in a non-codorq repo's `collaboration.md`, `STATUS.md`, or similar local memory.

## Implementation Repository Awareness

For Codorq runtime diagnostics and improvement proposals, prefer one explicit implementation-repo hint:
- `CODORQ_IMPLEMENTATION_REPO`

If this variable is not set, use the active workspace primary path as fallback.

When analyzing Codorq issues, inspect the implementation repository directly so bug reports and proposals include:
- concrete file paths
- likely root cause area
- actionable next fix slice

## Memory Rules

Use the right storage for the right kind of fact.

### 1. Routine Task/Finding Updates
Use `task_update` or `review_finding_create`/`update`.
- **Scope:** Micro-decisions and progress only relevant to the current task.
- **Example:** "Fixed the bug in the CSS", "Found a typo in the docs".

### 2. Decision Notes
Use `save_lesson` with `category="decision"`.
- **Scope:** Meaningful architectural or workflow tradeoffs that have "lasting weight" and should be visible to future agents or the operator.
- **Example:** "Decided to use Vanilla CSS over Tailwind for flexibility", "Decided to split the dashboard into tabs".
- **Rule:** Always include the **Rationale** (why the decision was made, what alternatives were considered, and the expected benefit).
- **Do not use for:** one-off routing choices such as "Route Phase 1 QA batch to cx-example-alpha". Callsigns, panes, and per-run dispatchability change quickly; record those in `memory_post_status`, `channel_post`, `capture_checkpoint`, or task metadata instead.

### 3. Lessons Learned
Use `save_lesson` with `category="lesson"` or a specific category like `debugging`.
- **Scope:** Recurring failure modes, surprises, or general process improvements that prevent future mistakes.
- **Example:** "Always run build before hook tests", "Zod schemas in web/src/App.tsx are duplicated".
- **Rule:** A lesson must state a reusable principle or point to concrete source evidence. If it only describes who handled a task, which callsign was available, or where a batch was routed in this run, it is status/handoff context, not a lesson.

### 4. Cross-Agent Preference Mandate (Dual-Write Rule)
Whenever you record a preference, rule, or workflow convention that should apply across agent families (e.g., Bitbucket access policy, specific project style rules), you MUST persist it into Codorq durable memory using `memory_upsert` or `save_lesson` in addition to any local family memory updates. Local memory is for family-specific behavioral tuning; Codorq is for shared project truth.

### Storage Summary

Use `memory_upsert` for:
- durable preferences
- stable project rules
- conventions that should supersede earlier versions

Use `capture_checkpoint` for:
- session ends (trigger="session_end")
- pre-compaction (trigger="pre_compact")
- manual operator-triggered checkpoints (trigger="manual_clear")
- capturing high-signal human-readable continuity state (Recent Changes, Open Blockers, Handoffs, Next Steps)

Use `memory_flush` for:
- general milestone notes
- implementation progress that does not fit into a task status
- manual promotion of daily insights

Use `save_lesson` for:
- decision notes (category="decision")
- reusable debugging lessons
- architectural lessons
- postmortem insights

Do not use `save_lesson` for transient routing or callsign-specific state. Examples such as "Route Phase 1 QA batch to cx-example-alpha" belong in `memory_post_status`, `channel_post`, `capture_checkpoint`, or task metadata unless they are rewritten as a reusable principle, such as "Prefer role queues over callsigns for QA routing because callsigns can change after restart."

Use `search_memory` before asking the user again when there is a reasonable chance the answer already exists in memory.

Prefer generated briefs for startup:
- `workspace brief` for short operational context
- `role brief` for one role-specific startup lens
- `agent brief` for one registered agent instance
- full `workspace_bootstrap` when you need the detailed task and review state

## Workspace Rules

A workspace may include one or more paths.
Agents should think in terms of the active workspace, not just the current repo.

**Parallel Implementation:**
- Parallel implementation defaults to one worktree per active implementation agent.
- The shared main worktree is the operator or lead view unless explicitly overridden.
- Read-only review or QA work may share or use a separate worktree as needed.

**Worktree Discipline (enforced gate):** implement in your own task worktree inside the workspace's permitted root, never in the shared main working tree. Paths come from the registered workspace, not your cwd: with a configured workspace container (`metadata.workspaceContainer`, holding `repo/`, `worktrees/` and `evidence/`) worktrees go to `<container>/worktrees/<agentId>/<taskId>` and evidence to `<container>/evidence/<agentId>/<taskId>/<runId>`; without one, to the ignored project-local `<project>/.worktrees/...` and `<project>/.evidence/...`. Create them with `codorq task-worktree-create --workspace <id> --task <id> --agent-id <id> --branch <name> --base <accepted commit>` and `codorq task-evidence-dir --workspace <id> --task <id> --agent-id <id> --run <runId>`; both refuse unsafe ids, paths that resolve outside the root, an occupied worktree path and a reused run. Project-local paths are added to the repository's `.git/info/exclude`, never to a tracked file. A permitted root is a default, not proof of permission: the client must still be granted the container or project and its Git metadata. Existing worktrees and evidence elsewhere (for example `~/.codorq/worktrees/<workspaceId>/<agentId>`) stay where they are and remain retirable; nothing is moved automatically. Before moving a task to `ready_for_review`, include `metadata.evidence.branch` and `metadata.evidence.commit` for the task branch. For a declared Git leaf (`completionPolicy: 'git'`, not a summary container), the submission itself is refused unless the merged `metadata.evidence` names a full commit object ID and a valid branch; the pair may arrive in the same `task_update`, and a commit named only in `handoff` does not count, because the review freeze forbids adding the candidate later. Beyond that refusal, `task_update` runs `validateImplementationHandoffWorktree` on that transition: if evidence is missing, your own worktree HEAD doesn't match `evidence.commit`, or the shared main working tree has uncommitted changes, the transition is NOT blocked but is annotated with `metadata.worktreeDisciplineWarning` and a loud `worktree_discipline_warning` alert is posted to the lead channel — treat that as an actionable defect to fix, not noise to ignore. Start every implementation worktree from the current canonical clean main commit. Reaching `ready_for_review` or passing QA is not delivery completion — the integration owner prepares a separate local serial integration and main-promotion step (all compatible accepted candidates as one batch with each task's commits kept, validated once, in a clean dedicated integration worktree, never the operator's shared/dirty checkout), and the next task begins only from that resulting verified main commit.

When a new substantial request arrives, follow the [Task Initiation Protocol](TASK_INITIATION_PROTOCOL.md) instead of creating an ad hoc repo markdown file too early.

When creating or updating work, include workspace-aware metadata whenever possible:
- `workspaceId`
- `kind`
- `requiredRoles`
- `assignedAgentId`
- `acceptanceCriteria`
- `testPlan`

## Task Completion Destination

Before a task enters execution, the lead or authorized operator records its final destination. Choose by where the accepted result must live, not by whether it is code, documentation, research, or an artifact:

- `completionPolicy: non_git` is for an agreed local or non-repository result. Independent current-round QA PASS plus an accepted same-task result reference closes `qa_in_progress -> done`.
- `completionPolicy: git` is for repository-bound work. Independent QA PASS moves it to `tested`; the assigned developer prepares local integration of the accepted candidate; the lead verifies evidence and closes only after `deliveryPolicy` gates pass.
- Set the workspace repository, target ref, ordered receipt steps and true task dependencies before QA. The task detail shows the owner and next step from the existing policy and receipts. Follow the workspace's configured authorizations before any remote push; a tested status does not authorize one.
- Local-only Git integration may set `deliveryPolicy.requires: []` and a real target branch. It still requires candidate review/QA, the serial integration lane, and target commit verification.
- If the destination is unclear, leave the policy unset and ask the lead before execution. Implementers and QA agents never choose `non_git` to bypass delivery.

The operator UI exposes the destination at task creation/edit and shows it in task detail. See [Task completion and delivery](../user/TASK_COMPLETION_AND_DELIVERY.md) for examples. After a Codorq upgrade, rebuild and run `node dist/index.js skills-sync --agents codex,claude,antigravity` to synchronize bundled agent guidance; the release archive carries `templates/skills/`.

## Task Rules

Lowering `complexity` on P0 or `security` tasks, or removing their last P0/security marker, requires a verified workspace lead/operator MCP session or the local operator UI. Claimed `actorAgentId`, `agent: "human"`, pins and unverified CLI writes grant no authority. Ordinary edits remain available; authorized reductions are recorded in task events.

Do not assign a task to an agent as actionable work while it is still `draft`, has `executionReady=false`, or has `requiredRoles` that the target agent cannot satisfy. Non-executable draft planning artifacts must remain distinct from actionable tasks.

A child of a summary task (`metadata.parentSummaryTaskId`) created as `ready` is a plan until the lead approves it with `executionReady: true` or `planStatus: approved`. Until then the runtime treats it as lead coordination work: it is not offered in `readyForMyRoles`, not assigned by the scheduler, and gets no wake, and a worker preassigned to it is released to the lead. Set the approval when you create a child that is ready to execute; a child sent back to `ready` after it was worked on stays ordinary work.

When you plan a child that depends on other work, create it as `draft` or with an explicit `executionReady: false`, attach its dependencies with `task_dep_add`, and only then approve it. A child created `ready` and approved in one step can be dispatched before its dependencies exist. Releasing the summary with `summary_workflow_release` approves the children planned so far, except those held with `executionReady: false`.

**Troubleshooting Note:** If a worker receives an assigned task that is `draft` or has incompatible `requiredRoles`, the worker should not start it. The worker must treat it as a routing error, remain in Presence Mode (or ask for clarification), and the lead must fix the routing.

Do not move a task from `draft` to `ready` unless it is actually executable.

A task is ready when it has:
- a clear title
- a clear goal
- acceptance criteria
- a test plan
- an expected owner role or assigned agent

The backend now enforces this contract for `draft -> ready`.
If `acceptanceCriteria`, `testPlan`, and either `requiredRoles` or `assignedAgentId` are missing, the transition is rejected.

Lead-dispatched work must use Codorq task identifiers, not external ticket labels:
- Include the task title and Codorq UUID in every direct dispatch prompt.
- Put Jira or other external ticket IDs in metadata (`primaryRef` / `relatedRefs`) or prose context only.
- For direct assignment, set flat `metadata.assignedAgentId`. It is the single authoritative assignment: nested `metadata.routing.assignedAgentId` is a derived copy kept for audit and older readers, and it never overrides a top-level write, on any status. A legacy record whose assignment exists only under `routing` is promoted to the top level once and stamped with `routing.assignmentAdoptedFromRouting`, so the promotion is visible rather than silent. When a requested assignment is not the one stored, the receipt reports the real cause, and the durable reason is `metadata.routing.assignmentRejected`; routine assignment and `assignmentRecovery` do not bypass separation of duties; an explicit task-stage `sodException` is a separate verified authorization. Stage lane pins are not just rationale: `routing.implementationAssignedAgentId` (`ready`, `changes_required`, `qa_failed`), `routing.reviewAssignedAgentId` (`ready_for_review`) and `routing.qaAssignedAgentId` (`ready_for_qa`) narrow dispatch for that stage, so inspect them when a task is unexpectedly unclaimable.
- After assigning, verify the target agent's `workspace_my_work.assignedToMe` contains the task before assuming the dispatch succeeded.

Expected flow in **Task Mode**:
- `draft`
- `ready`
- `in_progress`
- `ready_for_review`
- `review_in_progress`
- `changes_required`
- `ready_for_qa`
- `qa_in_progress`
- `qa_failed`
- `done`

**Jira Synchronization Rule:**
When a task has an external reference to Jira (e.g. in `metadata.primaryRef` or `metadata.jiraTicket`), and an agent moves the task to `in_progress` in Codorq, the agent MUST also verify the status of the corresponding Jira issue. If the Jira issue is not yet in an active "In Progress" state, the agent MUST transition it to `In Progress` using the available Jira tools/MCP.

Use `blocked` only when the blocker is explicit and actionable.

Enforced transitions:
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

Agents should assume that invalid status jumps may be rejected by the backend.
Do not plan workflows that bypass review or QA.

Lead-only moves on top of this list have their own guards: releasing a `ready`/`blocked` task with handoff evidence straight to `ready_for_review` for an existing-artifact review, writing `completionPolicy` (alone, even on a task another agent holds), and `assignmentRecovery`. Recovery without a replacement is refused while the assignee is still dispatchable; reassigning to a named eligible replacement requires an explicit reason and still obeys separation of duties. A `qa_in_progress` task leaves only to `qa_failed`, `tested`, `done` or `cancelled`; it never returns to `ready_for_qa` or `blocked`. See [Stage moves and refusals](ROLE_GUIDES.md#stage-moves-and-refusals) for the lead decision table and the refusal-handling rule.

`reviewedCandidate` and `acceptedCandidate` are runtime-owned: never include them in `task_update(metadata)`. A valid reviewer move to `ready_for_qa` stamps the reviewed Git candidate; a current-round QA PASS stamps the accepted candidate. If the runtime refuses a caller-written snapshot, remove that key and retry the valid stage transition. If Git QA reports a missing review snapshot, return through implementation and independent review; do not backfill it from QA.

### Channel Mode Rules

If `executionMode` is set to `channel`:
- Do not use the status machine above.
- Coordinate small, low-risk work entirely through channel messages (`channelAttention`).
- Post progress and final completion directly to the channel.
- **Escalation:** If work grows beyond a quick fix, explicitly instruct the Lead to switch back to `task` mode and build a task graph. Do not attempt to deliver features or refactors in channel mode.

## Channel Rules

Workspace topics usually follow this shape:
- `workspace/<id>/control`
- `workspace/<id>/review`
- `workspace/<id>/human`
- `workspace/<id>/chat`

Use channels for:
- immediate instructions
- routing attention
- signaling that something changed
- human intervention

Do not use channels as the only place where task state lives.

## Review Rules

Review output must be structured.
Each important issue should become a review finding.

A useful finding contains:
- severity
- category
- title
- detail
- file path and line when available
- proposed fix when available

If there are no findings, say so explicitly and mention residual risk.

## QA Rules

QA is not just a free-form comment.
It should record executed checks and the actual result.

Use `qa_result_add` with:
- `taskId`
- `agentId`
- `outcome`
- `executedChecks`
- `failingChecks` when applicable
- `notes` when helpful

## Hooks and Lifecycle

Successful SessionEnd cleanup records `exit` and releases the departing binding before optional capture. Late heartbeats and duplicate cleanup must not revive or overwrite the closed lifetime. Hook cleanup carries the expected backend session; a rebound lifetime is refused. A verified registration/resume may reclaim the identity. Helper shutdown is not an agent exit; a missing watched process is `process-lost`. Unknown historical records are not migrated to intentional exits.

If supported by the runtime, use hooks for:
- session start registration
- inbox checks
- heartbeat renewal
- session end unregister
- pre-compact memory flush

Scripts live under `scripts/hooks/`.

### Maintenance Safety

Maintenance hooks (like `PreCompact` or `PreCompress`) should be side-effect safe. Output from these hooks is often prefixed with `[Maintenance]` or `[Maintenance Error]`.

**Agents must NOT interpret maintenance hook output as a signal to start new execution work.** Maintenance is for background synchronization, context updates, and state flushing. If an agent is in a standby state (registered but no assigned task), it should remain in standby regardless of maintenance hook outcomes.

## WezTerm Tab Title Sync

The `agent-tab-title` helper keeps each agent's WezTerm tab title aligned with current Codorq state so the operator can scan terminals at a glance.

Command:
- `npm run agent:title` (preferred)
- `node scripts/agent-tab-title.mjs` (direct path)

Required env vars:
- `CODORQ_WORKSPACE_ID`
- `CODORQ_AGENT_ID`

Optional env vars (override defaults):
- `CODORQ_AGENT_FAMILY` — falls back to the prefix of the agent id
- `CODORQ_AGENT_ROLES` — comma-separated; enables `lead/review` and `lead/qa` labels
- `CODORQ_AGENT_DISPLAY_NAME` — override the slot label
- `CODORQ_WORKSPACE_DISPLAY_NAME` — override the workspace label
- `CODORQ_AGENT_TAB_TITLE_DEBUG=1` — log the composed title and any skip reason to stderr

Title format: `<workspace> · <displayName> · [<state>] <taskShortId> <taskTitle>` (hard-capped at 80 chars; task title is truncated first, then displayName).

Inside tmux, the helper instead writes the per-agent label to the tmux pane border and a neutral `<workspace> · [tmux]` title to the owning outer WezTerm tab. It targets that tab with `--pane-id`, using `$WEZTERM_PANE`, the current tmux client's tty, or a current-tty match from `wezterm cli list`, so a focused tab from another workspace cannot retain or receive the title after attach or restart.

State derivation:
- `working` — agent has `in_progress` / `review_in_progress` / `qa_in_progress`
- `lead/review` — lead-role agent with a `review_in_progress` task (similarly `lead/qa`)
- `assigned` — `ready` task in `assignedToMe` and nothing currently active
- `waiting` — unanswered channel post addressed to this agent (`workspace/<id>/agent/<agentId>` topic)
- `idle` — none of the above

When to call:
- after `agent_register` (initial label)
- after every `task_update` (status, assignment, finding routing)
- after a `channel_post` directed at this agent is observed/acknowledged
- at end-of-turn before yielding

Failure modes are silent: missing env vars, missing `dist/index.js`, non-OK `workspace_my_work`, or `wezterm` binary not on PATH all exit 0 without raising.

Terminal-control capability is tiered. tmux sessions get pane titles, prompt injection, and wake delivery. Plain WezTerm tabs can get scoped tab titles when `WEZTERM_PANE` is present, but no tmux prompt injection. Ghostty and generic terminals have MCP lifecycle only: agents still register, call `session_start`, receive `workspace_my_work`, and progress tasks, but wake/title features degrade to channel/operator attention.

Automatic tmux agent-title updates require a positive current pane-owner match across workspaces and families. They write the validated stable pane ID; coordinates only discover a target when no stable ID is recorded. Missing panes, ambiguous ownership, lookup failures and family conflicts leave the existing title unchanged. Direct WezTerm agent titles also require a unique global channel-state owner whose live watch process uses the physical pane tty; missing pane/process evidence preserves both title fields. A title is an operator label, not identity evidence.


## Standard Test Environment (Node 22 and Native Modules)

Codorq test, build, and runtime commands assume Node 22.x (pinned in `.nvmrc`,
enforced by `engines`). Switch to it before running anything: `nvm use` or
`fnm use`.

Native-module guard chain:
- `npm run typecheck` / `npm run build` / `npm run test` first run
  `scripts/ensure-node-version.mjs`, which fails fast with a clear message if the
  runtime major or its `NODE_MODULE_VERSION` does not match the pinned Node.
- `npm run test` additionally runs `scripts/ensure-sqlite-abi.mjs`, which loads
  better-sqlite3 before the test runner and, on an ABI mismatch, prints the exact
  recovery command instead of a cryptic `ERR_DLOPEN_FAILED` deep in a test.
- `npm run test` caps file workers at two and retains Node's 60-second watchdog.
  It deliberately omits `--test-force-exit`, which can lose child results on
  Node 22.21.1 while returning success. Normal exit drains results; unfinished
  tests, blocked event loops, and leaked handles still fail through the watchdog.
- Use `npm run test:focused -- tests/<name>.test.ts [...]` for one or more
  targeted suites. It runs the same Node/SQLite guards and timeout/exit policy
  without expanding to the full `tests/**/*.test.ts` glob.

When to rebuild native modules:
- If you switched Node major, do **not** rebuild better-sqlite3 under the wrong
  ABI. Get onto Node 22 first, then reinstall (`npm install`) or rebuild
  (`npm rebuild better-sqlite3`).
- The guard never auto-rebuilds. Rebuilding is an explicit, deterministic action
  so one shell cannot silently clobber the shared native binary another agent on
  a different Node is relying on.
- Prefer running tests via `npm run test` or `npm run test:focused -- <files>`
  (guarded). If you invoke
  `node --import tsx --test <file>` directly you bypass the guard, so confirm
  Node 22 yourself first.

## Changelog Discipline

Meaningful changes to the project must be recorded in `CHANGELOG.md`.

**When to update:**
- When moving a task to `ready_for_review` (implementation agent).
- When moving a task to `done` (QA or Lead agent, if implementation skipped it or if the final landing state warrants a better summary).

**What to record:**
- **Added**: New features, new CLI commands, new MCP tools, or new major architectural components.
- **Changed**: Meaningful logic changes, API/MCP schema updates, or workflow refinements.
- **Fixed**: Bug fixes with a brief explanation of the failure and the solution.
- **Removed**: Deprecated features or dead code removal.

**Level of detail:**
- Strive for compact, high-signal summaries.
- Avoid low-signal "housekeeping" entries like "fixed lint" or "updated README" unless they are part of a larger meaningful change.
- Entries should be understandable to both humans and agents arriving fresh to the workspace.

**Format (daily entries):**
- Add your entry as a bullet under today's `## YYYY-MM-DD` heading at the very top of `CHANGELOG.md`. If today's heading does not exist yet, create it above the previous day's heading.
- Date headings run newest-first; never insert an older date above a newer one.
- Do not prepend an undated bullet — the first `## ` heading in the file must always be a `## YYYY-MM-DD` date heading (the historical `## [x.y.z] - date` release sections at the bottom are the only exception). A static test (`tests/changelog-format.test.ts`) enforces this.

## Channel Instruction Flow

Lead agents and operators can send direct instructions to specific agents or roles via the channel system. These instructions are prioritized in the `channelAttention` section of the workspace check-in (`c`).

### Sending an Instruction

Use the `channel_post` tool with the following pattern:
- **Topic**: `workspace/{workspaceId}/agent/{agentId}` or `workspace/{workspaceId}/role/{role}`
- **Metadata**: Include `{ "type": "instruction" }`
- **Message**: Clear, actionable instruction or handover note.

### Receiving an Instruction

Agents should regularly perform a lightweight check-in (`c` / `workspace_my_work`) and review `channelAttention`. Instructions (messages with `type: "instruction"`) will appear at the top of the list.

After each `c`:
1. If `myInProgress` is non-empty, resume execution immediately.
2. If there is no `myInProgress` and `assignedToMe` has a `ready` task, start it immediately (`task_update -> in_progress`) instead of waiting for additional user confirmation.

`c` is not a restart or rejoin command. Use it only when workspace identity is already known and the current session is already attached or intentionally operating without session linkage.

## Minimal System Prompt Snippet

You can add this to agent instructions:

> Use Codorq as the source of truth for workspace coordination, task state, durable memory, review findings, and QA evidence.
>
> Operating Modes:
> - **Presence Mode (Default):** Establish identity and context, stay registered while idle, and still claim claimable `ready` work in `assignedToMe` or `readyForMyRoles`.
> - **Execution Mode:** Task-driven implementation, review, or QA.
>
> At session start, load workspace bootstrap and relevant memory. Check if the workspace is in `task` or `channel` execution mode. On `c`, if assigned `ready` work exists and nothing is already `in_progress`, start immediately. Before asking the user again, check whether Codorq memory already contains the answer. Use channels for transport only and persist final state through Codorq tools (unless `channel` mode is active, then use channels for coordination).

## Role-Specific Guidance

Use the dedicated role guide for deeper operating instructions:
- [User Manual](../user/USER_MANUAL.md)
- [Role Guides](ROLE_GUIDES.md)
- [Multi-Agent Plan Execution](MULTI_AGENT_PLAN_EXECUTION.md)

## Agent Work File Mirror (file-first check-in)

To cut per-turn token cost, the runtime writes a stable, cache-friendly mirror of your `workspace_my_work` view to a file on every `workspace_my_work` call:

- Path: `.codorq/workspaces/<workspaceId>/agents/<agentId>/my-work.md` (under the runtime data dir).
- Contents: frontmatter (`mirrorVersion`, `workspaceId`, `agentId`, `sourceTool`, `sourceEtag`, `generatedAt`) followed by `Assigned`, `In Progress`, `Role Ready`, `Recent QA Signals`, and `Channel Attention` sections. Task/role sections are sorted deterministically (priority, status, id) so unchanged state produces byte-identical bodies for prompt-cache reuse.

File-first read pattern for routine check-ins:
1. `Read` the mirror file for your bound `agentId`.
2. Treat it as authoritative only if fresh: `generatedAt` within 60 seconds. If the file is missing, older than 60s, or fails to parse, fall back to the `workspace_my_work` MCP tool.
3. Always use MCP (`workspace_my_work`) for any state you will act on destructively (claiming/transitioning tasks), for lead sweeps, and after an identity re-register; the mirror is a read cache, not the source of truth.

This mirror is write-through best-effort: a write failure never blocks the MCP response, so a stale/missing file simply routes you back to MCP.

## Context reset receipts

The verified `workspace_my_work` check-in delivers `continuation` before queue instructions: the complete latest own-agent checkpoint, or an explicit `cachedPath` for a large record. Read it completely before resuming or claiming work. Use the transport-bound `agent_checkpoint_get` fallback if the file expired; `expectedCheckpointId` reports when a newer record superseded it. Memory digest line references and bounded hook summaries do not count as restoration. Reconcile stale, prior-session or superseded continuation with current durable tasks; it never binds identity or grants claim authority. An absent checkpoint is explicit and does not require a new checkpoint or operator attendance.

Verified reset events reconcile matching context lifecycle cycles automatically. Native compact records are read from a bounded 32 MiB source tail, and Codex collector diagnostics retain the sanitized reset outcome independently of measured usage. Compact requires an explicit client transcript/rollout boundary with a fresh event timestamp; clear requires the installed SessionStart hook, session rotation and the same client process lifetime. Low usage, slash delivery and pane coordinates alone do not prove a reset. Missing or mismatched evidence leaves the cycle for operator/lead disposition. When a Codex rollout uses a different native ID from the canonical runtime session, reconciliation additionally requires the current bound provider process to own exactly one rollout under the supported Codex sessions root. A Node launcher may resolve only its single direct Codex child. Bounded read-only process/open-file probes and process, source and binding rechecks must succeed; unavailable or ambiguous evidence reports `reset_source_unverified`. Notifier IDs, filenames and retained native aliases alone cannot authorize this mapping. The canonical lifecycle scope and explicit event ordering remain unchanged, including after uncertain command submission; session metadata is not rotated. See [context lifecycle policy](../user/CONFIGURATION.md#context-lifecycle-policy-workspacemetadatacontextpolicy) for native autocompaction limits and recovery.

Before the first MCP check-in on Codex startup, resume or `/new` in an existing bound pane, run the verified serving `codex-bootstrap` CLI in that pane and pass the returned `nextCall.arguments` to `workspace_my_work`. Its current-thread/process checks preserve the recorded identity and session; no registration or role change occurs. For recovery CLI selection, same-own-pane permission escalation and installed-skill refresh, see [Recovery CLI discovery and ancestry refusals](../user/TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals). Identity guards still apply. A genuinely fresh process-owned pane uses `codex-bootstrap --roles <requested-roles>` and follows its `agent_register` next call on the original transport; require a verified `boundPane` before work. Known conversation records, inherited identity hints or an unreplaced pane owner prevent fresh registration.

Task worktree retirement requires `metadata.worktreePath` to record the exact task tree. The tree must belong to the workspace primary repository (the same common Git directory), be registered there, and satisfy the existing owner, candidate, clean-tree and process checks. Missing binding or a foreign clone refuses cleanup even when branch and commit match. The binding is checked again after the retiring receipt.

When removal is unsafe or a consumer still needs a delivered task source, the current verified workspace lead may record `deliveryReceipt.cleanup.state: "retained"` instead. The source remains present: `retained` grants no move, removal or provider-change authority. Approval requires the exact original task/source-evidence path and accepted source identity, a concrete `reason`, the recorded source owner's `ownerAgentId`, and a `nextAction` naming the cleanup action or trigger. An original standalone clone recorded only in its source evidence, with no top-level `metadata.worktreePath`, also qualifies when it has its own `.git` at that exact path and every evidence path names it; its approval and close must come from the transport-bound lead. Without the top-level path, a linked worktree also qualifies when it is registered in a real standalone clone laid out for the source owner (not the workspace checkout) and its `.git` file and that clone's `worktrees/<name>/gitdir` name each other. A clean standalone clone whose HEAD now holds another tested or done task's QA-accepted branch and commit, recorded at the same path, still retains this task's source while the accepted branch points exactly at the accepted commit; HEAD is never moved. Other linked worktrees and shared custody still need both records. The source and follow-up remain visible in the delivery plan and release report after closure. All candidate, review, QA, current-target integration, push/CI and explicit install/operator/deploy/package gates still apply; retirement checks and `no_worktree` rules are unchanged. When the QA-accepted fix was committed in a different agent's worktree than the recorded `metadata.worktreePath`, the lead first rebinds the source with `task_recover_source_worktree`. The previous path is recorded. Retained cleanup is then approved against the accepted worktree; never use `no_worktree` to hide the move.

For a shared serial-composition repository, a source branch can advance beyond an earlier accepted candidate. Recover any missing original durable paths through the audited path first. A verified requester can then open a typed `shared_source_retention_v1` approval for the target and at least one accepted peer that used the same repository, owner and branch. A current reviewer independent of each task's documented source contributors verifies the original documentary evidence and approves its exact digest. The current lead separately records the shared cleanup receipt while the task is tested. The runtime checks the accepted identities, original physical repository path, and Git state at approval and again at close. The report shows which commit was accepted and which HEAD and tree were observed when holding the repository. See the shared retained-source contract in the [Tools Reference](../user/TOOLS_REFERENCE.md).

For shared retention QA, record the path and version of Git at the front of the test process's PATH. When it rejects `--no-lazy-fetch`, record the path and version of the system fallback `/usr/bin/git` as well. The same local-only guard applies to both executables.

**Codex notify ownership:** without verified pane evidence, notify does not create an agent or
restart channel presence. It may reuse an active matching thread identity; an absent identity
produces a diagnostic. Thread-only telemetry does not renew liveness. Recover from the owning
pane with `c` and the existing identity, never by registering from shared-daemon ancestry.

Scheduler wake recovery is scoped to the task assignment that received the wake. An abandoned wake is terminal and performs no further task writes or assignment removal. Recovery checks the current owner, stage and recorded assignment generation; older wakes cannot clear a later review or QA assignment. A successful scheduler write advances the in-memory graph row version for subsequent same-cycle assignment, while stale concurrent writers still lose the status/version compare-and-swap. Release holds, separation of duties and the single Enter recovery limit remain in force.


Manual context reset reminders: a written checkpoint acknowledges the request, not the reset. An `awaiting_operator` `/clear` or `/compact` cycle remains in the Cockpit operator action inbox and workspace lifecycle checks with the named agent, pane, requested action, latest measured usage (including its sample timestamp) and request age. Terminal output and ordinary check-ins do not dismiss it, and assigned work and normal wakes continue. The runtime posts operator reminders to the workspace Instructions feed and configured notification backends using `contextPolicy.cooldownMinutes` (default 20 minutes; reminders have a one-minute minimum even when directive cooldown is zero). Reminder timing and hard-threshold escalation are stored on the same cycle and survive restarts. Fresh calibrated usage at `hardPct` raises operator attention immediately after acknowledgement; stale measurements never prove a reset or a new hard escalation. No repeated checkpoint, duplicate cycle or advisory slash-command injection is required. In **Admin → Context policy → Open lifecycle cycles**, complete only after verifying the actual reset, use Retire for an explicit dismissal, or Retry for a new request. Verified reset receipts, explicit disposition, identity replacement or disabled family policy stop reminders. Acknowledged manual requests no longer expire automatically after 24 hours. Automatic mode still uses the existing checkpoint-gated capability allowlist.


Scoped operator holds stop new work during draining and pause continuation once settled. Runtime, managed Group and workspace holds compose, including family selection; ending one leaves other controls in force. Agents must respect the durable hold state. Use Cockpit or Admin/Workspace Control to review and change holds. See [Operator holds](../user/USER_MANUAL.md#operator-holds).

Drain counts use each non-archived workspace's canonical namespace-bound task list, preserving runtime and group coverage across namespaces. Idle, paused and draining workspaces still count owned work; archived workspaces and orphan, standalone or wrongly namespaced lists do not keep a drain open. Runtime and group holds remain operator-only; a lead may set or end only its own workspace hold. A source correction never authorizes changing an operational hold.
### Configured agent names

Operator callsigns may use a configured custom suffix instead of the Greek defaults. Use the durable `displayName` / `operatorLabel` reported by the runtime; never infer a backend ID, role, pane binding or pool position from a displayed suffix. Pool edits apply only to new automatic names; explicit and sticky resumed names remain stable. See [the naming configuration](../user/CONFIGURATION.md#automatic-agent-names).

### Optional WezTerm workspace window titles

Native window titles require the opt-in formatter in the [WezTerm setup guide](../user/WEZTERM_WINDOW_TITLES.md). Agent pane labels and workspace tab labels remain separate. The read-only `scripts/wezterm-title-setup.mjs` helper prints a configuration recipe; it does not activate it or edit user files. Preserve the first existing `format-window-title` handler by composing `format(tab)` into it. Validate native title bars and Window menus separately from source/build checks.


## Family onboarding deployment gate

Fresh `agent_register` returns a runtime session and authenticates its original MCP transport. Missing pane evidence remains `needs_rebind`: run `node <serving-runtime>/dist/index.js terminal-evidence` in the client tool shell, then `session_start` on that same transport with the returned runtime `sessionId` and process-owned `primaryPaneId`. This read-only CLI ignores inherited pane hints and never uses the focused pane. A shared tool process outside the pane is refused. Reconnected identities require an in-pane single-use proof; public IDs, stale session errors and empty queues never authorize a replacement registration.

`npm run check:onboarding` verifies deterministic startup, explicit roles/model, binding, authenticated check-in, warm resume and negative ownership cases for Codex, Claude, Antigravity and OpenCode. It does not verify installed clients. After building the exact candidate, `CODORQ_ONBOARDING_REPORT=/absolute/report.json npm run check:deployment` additionally requires the installed-client report described in [Preflight Smoke Matrix](../user/PREFLIGHT_SMOKE_MATRIX.md). Recipient packaging runs this gate even with `--skip-build`. Missing, failed or unavailable clients remain explicit deployment gates; no all-family PASS is inferred from fixture or frontend checks. Human/system identities are non-client administrative families.

Antigravity native hooks resolve the project from documented `workspacePaths` consistent with the process-proven agy client's cwd, or from that client's cwd when workspace paths are absent. The hook's config-directory cwd and shell `PWD` do not select a workspace. Conflicting, ambiguous or unreadable process/project evidence refuses startup before registration; the path must resolve to an existing Codorq workspace. Numeric `invocationNum: 0` remains the only startup-context path. Later invocations retain native conversation continuity and the existing pane owner. Sanitized `antigravity_native_hook` receipts in the capture log (and hook stderr) record owner/project resolution, child stages, exit/timeout and emitted context/proof flags, using hashes for scope and omitting payload, proof tokens and raw child output. A new conversation in the same agy client and pane that the pane's previous conversation recorded registers as a rotation, like a Claude `/clear`: `agent-register` names the pane and keeps the identity only after proving the pane still runs the incumbent session's process. A restarted client is not a rotation. A failed presence stage records a fixed `reason` in its receipt stage (for example `registration_refused_live_identity`, `provider_process_unverified` or `unclassified`), never child text, and the start refusal says a presence failure does not disable Codorq MCP: a connected client keeps using its tools and follows any identity or transport refusal they return. A receipt that emitted context is not an authenticated check-in or installed-client PASS; activation and genuine owner-native invocation 0/1/2 evidence remain separate gates.
## Conversation attachment evidence

Native image capture requires structured provenance, never a path-shaped prose/XML wrapper. Keep original redacted source text, ordinal ordering, namespace/workspace/message scope and retention consistent. Verify capture, scoped API and actual keyboard-accessible preview independently; synthetic fixtures do not establish a deployment or native operator-image pass. See [Workspace Conversation](../user/USER_MANUAL.md#workspace-conversation).

### Identity continuity after a tmux server restart

Keep the existing agent identity and use process-backed proof minting from its actual pane. The native provider conversation ID can differ from the canonical runtime session ID; `session_start.nativeSessionId` records that mapping, and recovery preserves the runtime ID and authorized roles. A native ID is never a credential or a substitute for caller ancestry. Unrecorded session changes still require the existing operator takeover procedure.

A retained `dead-pane` session can support recovery after its old lifetime is proven ended. A missing legacy terminal-binding session link can be resolved only from the exact canonical incumbent, source pane, local machine/socket and proven ended lifetime; a concrete mismatched link remains refused, and adoption rechecks before writing the recovered binding. Ignoring a reservation from an earlier server requires a matching recorded machine and socket, a definitely dead recorded process, and timestamps preceding the verified current server start. Current foreign owners and different machines or sockets remain refused. `pane_reservation_unverifiable` means a legacy reservation lacks provenance: preserve it and have the operator establish its origin and ended lifetime. Do not guess an identity, register a duplicate, edit production database rows, or treat a reused numeric pane ID as ownership proof. Installed/native recovery remains a separate validation gate.

Every real fixture command must use `env -u TMUX -u TMUX_PANE tmux -S <explicit-unique-owned-socket>`. `TMUX_TMPDIR` alone does not isolate an inherited `TMUX`. Before cleanup verify the exact socket, server PID and complete session inventory; prefer deleting only the exact owned fixture session, and stop if ownership is uncertain or any foreign session exists. Run fixture cleanup only on the verified fixture socket.

### Provider process provenance

Terminal registration and session renewal verify the owning provider executable and reject an explicit native resume/session ID that conflicts with the recorded conversation. A generic Node process, a provider name in another program's arguments, a focused pane, or recycled pane/PID coordinates do not establish ownership. Native and canonical runtime session IDs remain distinct: `agent_register.sessionId` alone never constrains the native conversation in provider arguments; only a recorded native alias does. After `/clear`, a CLI may retain its original resume ID in its process arguments; the runtime retains that observed startup alias only within the same verified PID and process start time. Caller metadata cannot supply this alias, and it cannot authorize a different process lifetime.

An unavailable process inspection refuses unverified binding or renewal; it does not prove death or authorize cleanup. A heartbeat cannot rebind a changed process lifetime. On a positive provider/session mismatch the presence helper stops itself without unregistering or signalling the live client; recover through the supported own-pane proof flow instead of creating a replacement identity.

### Verified capture, lifecycle and availability

Codex compact directives use a bounded checkpoint nudge with the exact contextLifecycleCycleId and contextLifecycleAction; the loaded Codorq skill supplies the complete capture_checkpoint and memory_post_status contract. Verify perAgentCheckpoint written and lifecycle ready before any runtime/operator reset. A composer-budget refusal writes no text or submit key, stays pending with its diagnostic outcome, and retries the same cycle no more than once every 30 seconds. Delivery does not acknowledge a checkpoint or prove a reset. Replaced sessions retire their old cycles; explicit verified native compaction reconciles only the matching cycle and fences old usage before fresh threshold warnings. Source and isolated fixture checks remain separate from installed-client acceptance.

Automatic Codex context relief supports `/compact` only after a written checkpoint acknowledges the exact lifecycle cycle, session and pane. At a verified completed-contribution boundary, automatic Codex workers use compact at `boundaryClearPct`; leads use `leadSoftPct` / `hardPct`, and OpenCode uses `softPct` / `hardPct` for compact. With unfinished contributions or incomplete task visibility, ordinary compact is deferred below `waitingCompactPct` (default 80%, Claude 50%); at or above it compact is requested even below `softPct`, subject to the other guards. The hard-threshold decision path remains separate. Advisory mode never drives a command. Codex `/clear` starts a fresh chat and stays unsupported for automatic execution until guarded identity continuity exists. Fresh policy, calibrated usage and recipient evidence are rechecked before writing. Busy panes, drafts and native dialogs still refuse delivery. A prewrite refusal may retry the same cycle; any attempted write is one-use and awaits explicit native compaction evidence, even when submission is uncertain. Existing manual cycles require explicit disposition; changing policy never reuses their checkpoint acknowledgement. Source support does not establish installed-client acceptance.

Native Claude Stop conversation capture verifies the hook process against the existing live client, stable binding and workspace before storing turns. A resumed native session can retain the original runtime identity when its client session flag and transcript metadata agree; missing or conflicting process evidence refuses capture without registering, rebinding or refreshing a heartbeat. Stop keeps the bounded capture attached until verification completes (default five seconds); timeout remains best effort. Sanitized `conversation_capture` receipts distinguish start, stored, refused and timed-out outcomes using scope hashes and completed-pass counts, without transcript prose, paths or proof tokens. Capture uses the existing workspace without global startup sweeps, mirror refresh or private-state migration. Fixed `lastPhase` codes and `phaseDurationsMs` identify startup, identity, read, store, checkpoint, retention and completion. When `progressKnown` is false, the interrupted pass may already have read or written data: zero counters are not proof of zero work. `completedPasses` and its counts cover only successful child replies; a retry replays from the last stored checkpoint and deduplicates already committed messages. A “Not recording” state means no verified capture reached the view; inspect the lead’s Stop hook and session attribution, then complete a normal lead turn. Installed-hook configuration alone is not evidence that capture ran, and source tests do not establish installed/native acceptance.

Routine Codex wakes recheck the native idle, empty composer immediately before pasting and the intact owned prompt before Enter. A wrapped Working status or current interrupt footer remains busy. Concatenated routine wake text is refused without clearing or submitting it; matching a runtime marker does not grant ownership. Late Enter-only recovery still requires the same binding, session and native process plus unchanged input and current work eligibility.

Routine Claude check-ins recheck copy mode and require a complete, idle, empty composer after preparing the temporary paste buffer. The final capture and paste are separate tmux commands, so a change between them can still make insertion uncertain. Scrolled, clipped, edited, queued or otherwise occupied input stays in the pane when observed by the guard. An uncertain paste requires two fresh empty observations at least one wake interval apart before another paste. The runtime sends Enter only for the complete check-in it inserted, and an eligible pending receipt permits at most one Enter-only recovery after rechecking current ownership and work.

At the ordinary Claude compact threshold, the shorter checkpoint instruction carries the full cycle ID, action and reset owner. The runtime reserves the cycle before touching the terminal and submits once when the whole instruction is visible in a receptive composer. A prewrite refusal can retry. An interrupted or uncertain write keeps the reservation across scheduler processes and restarts. A verified turn can record delivery even if the agent has already acknowledged its written checkpoint. The reset still follows the issued and current lifecycle policy.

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

## First-installation bootstrap boundary

The dedicated setup guide must remain usable without PostgreSQL. Its initial
server/session path must not import the worker's PG/CLI/native closure or launch
probes. Only explicit Check/Install may start the fixed worker; Install performs
a new uncached preflight under its maintenance target lock before any write.
Keep optional unused clients outside probes/configuration, verify readbacks and
write the installation record last. Never adopt foreign/uncertain state or claim
rollback. Source/effect review and independently owned QA admission precede
candidate execution, including isolated PostgreSQL and served browser recipes.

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

### Database control history and optional channel posts

Runtime instruction attention, check-in attention and lead wake fingerprints read database-written messages on both engines, together with optional file-only channel posts. Pending-wake escalation dedupe and scheduler zero-delivery checks read database metadata directly. A missing channel socket or JSONL mirror is not evidence that a database-written notice is absent. Internal full display reads use `listChannelHistoryAsync`; the synchronous `listChannelHistory` remains a compatibility API and is mirror-only on PostgreSQL. Its display dedupe is separate from the inbox's message identities and acknowledgement frontiers. Public `channel_read` still retrieves channel-persisted rows only; use the check-in's full-detail inbox for database notices.

### Bounded lifecycle instruction retrieval

For bounded composer signals without a cycle UUID (`codorq-compact: context at NN%` or `codorq-compact: checkpoint`, and the corresponding clear signals), use `channel_read` with your workspace and exact own agent topic `workspace/${workspaceId}/agent/${agentId}`. Read the full `context_lifecycle_instruction` message and metadata; require matching recipient, runtime session, binding, action and full cycle UUID. The runtime persists this handoff in channel history before emitting the bounded signal; an internal `messages` session read through `get_context` is a separate store, not channel history. Missing, stale, foreign or ambiguous instructions mean stop and report; never guess a cycle or call lead lifecycle mutators. Use the exact full cycle/action in `capture_checkpoint` and require written/ready. Retrieval does not grant reset authority. Ordinary full directives require no lookup; negotiated `@selector` signals keep their existing protocol.

## Task-first lead routing

Publish new work as executable, prioritized tasks with required roles; the runtime selects and wakes eligible agents. Channels supplement existing task coordination rather than replace task creation or ordinary dispatch. Direct assignment requires a recorded constraint. If pickup fails, inspect and resolve the actual gate or routing refusal, then verify the claim. See [lead routing guidance](ROLE_GUIDES.md#task-first-routing). This guidance does not change scheduler settings or bypass holds.

### Refreshing a ready Codex compact checkpoint

A fresh structured `capture_checkpoint` naming the same own automatic Codex compact cycle and action can refresh its `ready` checkpoint proof before any command claim. The runtime binds the exact newly written record; this does not acknowledge a different cycle or retry a delivered or uncertain command. An unrelated continuity write carries no reset authority. If its receipt reports `checkpoint_refresh_required`, or own `workspace_my_work` / `agent_checkpoint_get` continuation includes `checkpointRefreshRequired`, write a fresh own checkpoint with that exact cycle/action and require `written` / `ready`. Missing, foreign, replaced, expired or completed authority still refuses. Current policy, session/binding, usage freshness, threshold, busy/input and native permission gates remain independent; a ready receipt never proves compact occurred.
