# Codorq Tools Reference

Managed fresh and resumed agent launches preserve the launcher process's explicit nonsecret `CODORQ_PG_SSL` setting without loading shell rc files. Configure the supported launcher/service environment or operator launch profile first; existing clients need an authorized same-conversation relaunch and normal identity check-in, not a new registration or only a tmux environment update. See [agent launch TLS settings](CONFIGURATION.md#agent-launch-tls-settings).

<!-- unexpected-agent-loss -->
An unreadable or future-version retained value is shown as a diagnostic-only row with metadataUnreadable: true, reason unexpectedAgentLoss_metadata_unreadable, unknown observation dates/generation and an operator-disposition deadline. It does not establish actual process loss and cannot reserve recovery. Lead check-in and idle reports stay readable; operators inspect the retained metadata through existing agent diagnostics before any authorized repair.

workspace_my_work leadView.unexpectedAgentLoss and workspace_idle_report.unexpectedAgentLoss report unresolvedCount and the oldest 25 unresolved incidents. Compact workspace_my_work receipts retain the count and up to three incidents even when noChange is true. Each incident includes agent/session generation, first/last observation, exact refusal, one guarded recovery outcome, lead owner, next action, deadline and notice request/persistence state. Use existing agent/session and scheduler delivery tools to inspect the remaining incidents and delivery evidence. These are diagnostic fields: reads/ACKs do not resolve them or authorize registration, takeover or live recovery.

Task scope: `task_create` exposes the existing nullable `releaseId`. For a root it selects membership; for a child it asserts equality with inherited membership, including explicit null for intentional Backlog. A conflicting parent returns `scope_mismatch` with the resolved root/release. Work whose membership lies outside existing active releases needs an explicit matching declaration before it is created ready or enters ready, except an undeclared standalone root in Backlog, which may stay there while a release is active and move later. Inherited children and roots already placed in another release still need the declaration. `task_release_move` supersedes a moved task's stale declaration with its target release. `metadata.releaseIntent: {releaseId: null | "release-id", reason: "intentional scope"}` records intent without moving membership or opening release gates. Initial blocked/review/QA-stage creation remains refused; those stages use existing guarded transitions. Membership changes still use `task_release_move` with its existing version and authority checks; task_update intent is only an assertion. Create/update receipts expose resolved scope and the release-policy gate; other claim guards remain required. Lead my-work/idle projections show release runway and a bounded integration queue with accepted commit, QA reference, owner, next gate, age and next waiting proposal. Neither a proposal nor a release-gate success grants execution authority.
## Lead wake submission diagnostics

Routine lead wake diagnostics distinguish a cadence refusal, an owned paste, and
a verified submission. A scheduler selection receipt does not establish delivery.

- `wake-pending-cadence-outcome` records the original reservation refusal
  (`existing_reserved`, `existing_pending`, or `reservation_cas_lost`). Its
  `firstRefusal` gives the first failed pending-reuse predicate, including
  `reuse_gate_skipped`, or is null when the pending slot was reused.
- `wake-partial-insertion-outcome` reports insertion confirmation, ownership
  confirmation and persistence (`not_attempted`, `persisted`, `failed`, or
  `unavailable`). Null confirmation means the observation was unavailable.
- `wake-inserted-recovery-outcome` reports the existing recovery branches.
  `consumed` means the composer was observed empty, `submit_attempted` marks
  entry to submit-only recovery, and `verified` requires a delivered result.

The events carry the existing submission attempt ID when available. They use
observations already made by the delivery path and omit prompt text, pane
captures, cadence tokens, fingerprints, and native identity data.

## Manual capture-to-reuse memory loop

The opt-in `memory_loop` protocol separates capture, independent review, strict apply/index, scoped lexical/vector/hybrid retrieval and explicit task use; see [the action contract and unexecuted product-corpus recipe](../memory/MEMORY_LOOP.md) for role, configuration, failure and real-provider acceptance gates.


A genuine current-round QA PASS can move Git work to `tested` even when the historical implementer is paused or its family is disabled in the workspace. Completion preserves source, reviewer and QA attribution. An explicit eligible delivery assignee or assignment clear takes precedence; otherwise an eligible live integration owner or implementer receives delivery work. If neither is eligible, delivery remains unassigned for lead routing. Disabled families still receive no new claims or automated wakes.

Post-pause dispatch distinguishes heartbeat freshness from verified terminal ownership. A quiet identity requires the same active session/stable pane, a live recorded process, current family CLI and no conflicting occupant. No heartbeat or wake ACK is fabricated. QA-only `ready` tasks receive an actionable assignment refusal: collect diagnostics in a dev/specialist implementation task through normal review/QA, or verify an existing candidate on its reviewed `ready_for_qa` task.

## Explicit task-stage SoD exception

Automatic role pull continues to choose independent reviewers and QA. A routine `assignedAgentId` write, prose instruction, old assignment or caller-supplied issuer is never an exception. To deliberately accept known same-task, source-provenance or inherited replacement conflicts, the verified local operator surface or the transport-bound **active current workspace lead** calls `task_update` on the existing queued task:

```json
{
  "taskId": "existing-task-id",
  "metadata": {
    "routing": {
      "sodException": {
        "authorize": true,
        "stage": "review",
        "agentId": "named-reviewer-id",
        "reason": "Why this known prior participation is acceptable"
      }
    }
  }
}
```

Use `stage: "qa"` for a task already `ready_for_qa`; review authorization requires `ready_for_review`. Issue the grant separately from a stage transition. The task must have workspace scope and `evidence.commit`. The runtime assigns the named agent and stamps task, workspace, stage, candidate commit, verified issuer, timestamp, reason and `independent: false`. Callers cannot seed an exception at creation or forge a stored record. `actorAgentId`, human labels and supplied `authorizedBy` do not establish grant authority. The lead includes their own bound `actorAgentId` for the metadata write. Ordinary role, capability and assignment validation still applies.

The same authorization applies to assignment, dispatcher/scheduler selection, `workspace_my_work`, claim, stage completion and the actual QA-result author. It covers only its named actor, task, workspace, stage and candidate; review authorization cannot authorize QA or transfer to a replacement identity. Candidate changes retire it, and rework needs a fresh grant. A verified operator or current lead revokes it with `metadata.routing.sodException: null`; subsequent conflicting claims/results/completion are refused. Agents execute the authorized stage and report the result with its exception disclosed, without inventing another independence requirement.

Task history records the grant/revocation and uses; queue SoD evidence, runtime review/acceptance snapshots and QA-result notes expose the exception. These checks are **not independent verification**. Identity, pause/drain, workspace/release holds, roles, capability, valid status transitions, blocking findings, concrete current-round QA PASS and delivery evidence are still required. Source-provenance fallback and solo mode remain separate policies with their existing limits.

In Cockpit task detail, expand **Explicit review or QA exception**, select the named stage agent, enter a reason and choose **Authorize exception and assign**. The panel shows the issuer, reason and active/inactive scope, with **Revoke exception** for an existing grant. The action requires a queued stage, candidate commit, active stage-role agent and reason; a server refusal reports other eligibility failures. This uses the verified local operator API, not an actor ID submitted by the browser.


Repeated sweeps route each blocking finding generation once. An eligible implementer keeps an active correction claim; an exact-commit correction handoff stays available for independent review. New or reopened blockers and candidate changes require fresh correction routing. Open blocking findings still prevent QA advancement and completion, and reviewer/QA separation of duties and workspace holds still apply.

Replacement identities inherit review/QA conflicts from explicit runtime recovery records, including multiple hops. Only the identities an agent replaced pass a conflict on: the agent's own task history, such as the QA finding it filed before recording its QA result, is judged by the ordinary same-ID guards. Pane reuse, duplicate cleanup, labels and legacy JSON hints do not establish lineage. An authorized explicit rotate with a verified successor records continuity; ambiguous legacy records require operator verification before recording recovery. Finding verification remains independent during correction; implementers may append correction evidence without resolving findings, including evidence and handoff on a `changes_required` task assigned to them, which is not a review decision. Result authors must be active; transport-dead authors first recover their transport. Keep original source actors in evidence. Missing, cross-workspace or cyclic lineage fails closed; rotation never grants lead authority.

Context lifecycle: A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred below the configurable waiting-task compact threshold (`waitingCompactPct`, default 80%, Claude 50%); at or above it, compact is requested even below `softPct`, subject to the other policy gates. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset.

This reference covers the main MCP tools you will use in Codorq v2.
It is intentionally workflow-oriented rather than exhaustively documenting every field.


Automated worker wakes require currently executable owned or claimable work. The runtime rechecks the semantic task queue before terminal delivery; role broadcasts require owned work, and a completed handoff wakes its actor only for another executable task. Empty or human-waiting queues remain silent, with `no_executable_worker_work` recorded for a refused delivery. Heartbeats maintain liveness without starting a turn. Direct agent/operator instructions, lead coordination, and checkpoint recovery use separate delivery paths. An explicitly addressed direct-channel follow-up to an agent that owns an active task (`in_progress`, `review_in_progress`, `qa_in_progress`) can wake that same live idle owner without changing its claim, or wait while its pane is busy and be delivered once when it is idle; the wait is cancelled when the agent's session or binding changes, the task ends or moves to another owner, or the agent checks in. The wake never acknowledges the message: it stays in the check-in inbox until the recipient acknowledges the page it read. Watchdog recovery requires a currently owned active task that is not waiting for a human decision.

Lead attention posted while the lead is working remains pending for terminal delivery. Routine lead wakes use one durable slot per exact runtime session across MCP requests, channel attention, scheduler retries and restarts. Busy ticks coalesce the latest state instead of queuing prompts; unread tasks and completion milestones remain durable. A verified `workspace_my_work` check-in acknowledges a submitted routine wake. Newer genuine bound work in the same current lead session can instead mark an older pending or reserved slot `superseded`, rotating its delivery token while retaining the latest attention and normal cooldown. Supersession does not acknowledge unread message bodies; read the addressed channels at a safe boundary. Session heartbeats, scheduler keepalive, inbox hints, timeouts and arbitrary actor IDs cannot supersede a slot. Newer delivery generations and busy panes, partial input, operator drafts and native decisions remain protected. A check-in must pass current identity and pane-presence gates before consuming its cursor. Acknowledgements recorded by another request service also release the scheduler's stale local wake reservation. Work evidence can supersede an older slot; only the verified check-in acknowledges it. Routine delivery keeps the configured cooldown, normally at least 120 seconds. Unacknowledged lead completions and addressed notices remain eligible for a reminder after cooldown even when the work queue is unchanged. Explicit operator directives and context recovery retain their existing authority and safeguards. Recent bound non-lifecycle MCP calls and actual pane/turn activity defer injection; operator input and workspace pause still prevent delivery.

The current lead receives unprocessed completions first in `workspace_my_work.channelAttention`. After processing or recording the disposition of a completion, send its `completionEventId` in `acknowledgeLeadCompletionEventIds`. Acknowledging a task or inbox cursor leaves completions pending. After processing a page of addressed notices, acknowledge that page with `acknowledgeCursor`. The runtime coalesces outstanding items into a routine reminder at eligible idle boundaries after cooldown.

Existing completion records are eligible again after upgrade. The previous task cursor could pass a completion that was outside the displayed page. Once the lead verifies its disposition and acknowledges its event ID, the reminder stops.

During long work, inspect `task_activity_ping.channelAttention.readRequired` at the next safe boundary and before another long tool group. Read and drain `workspace_my_work.inbox` and use `channel_read` for full instructions; `channelAttention` is only a sample. Checkpoint source preparation before following a genuinely higher-priority authorized instruction. Running admitted tests or process groups must honor their stop/completion/closure contract before switching. Priority grants no execution permission, identity replacement, busy-pane input, modal bypass or draft overwrite. The hint is bounded, read-only and may repeat: it neither marks messages read nor advances cursors or consumes wake slots. The ordinary heartbeat retains its existing activity semantics.

Before routine terminal delivery, pending-slot persistence precedes renewed recipient, claim, hold, process and composer checks. A proven refusal before any paste or key attempt returns only its own token to attention; an uncertain terminal write stays pending unless a verified recipient check-in acknowledges it or newer genuine current-session work supersedes its generation. After the final awaited hold read, routine delivery evaluates the caller claim together with the current pending token and state before synchronous native process/composer inspection and write. Protected approval delivery retains its caller-claim-before-hold ordering.

Claude hook upgrades require a separate operator installation step; rebuilding/restarting the runtime alone does not register `StopFailure`. See [Claude hooks after an upgrade](CONFIGURATION.md#claude-hooks-after-an-upgrade) for `hooks-install`, `hooks-doctor`, existing-session reload and the effect on wake guards.

## Control-Plane Rule

Use MCP tools as the normal agent control plane. MCP validates task transitions, persists audit events, updates tasks/findings/QA/memory/workflow rows, and applies response-size budgets. The channel socket is for live attention, presence, hooks, terminal push, and UI streaming; agents normally consume it through `workspace_my_work.channelAttention` and post through MCP `channel_post`, not by opening the raw socket. The CLI is a thin fallback or operator recovery wrapper around the same backend when MCP tooling is unavailable after hydration/retry; it must not replace MCP writes or raw-write the database.

## 1. Workspace and Agent Tools

`agent-unregister --id <agentId> --reason exit --expected-session <runtimeSessionId>` closes only the matching departing lifetime. The optional expected-session guard refuses stale cleanup after a rebind; hook callers use the backend session cached at registration. `agent_unregister` and operator closure retain history and route outstanding work. Ordinary heartbeats cannot reopen terminal lifetimes; use the verified resume protocol.

### `workspace_upsert`

Create or update a workspace.
Use it to define:
- `id`
- `title`
- `paths[]`
- `primaryPath`
- optional metadata

Use when:
- starting a new delivery scope
- grouping multiple related repos under one workspace
- updating workspace paths or labels

### `workspace_list`

List known workspaces in the current namespace.

Use when:
- you need to discover available execution scopes
- the human or agent needs to select a workspace

### `agent_register`

Register an agent instance into a workspace.

Important inputs:
- `workspaceId`
- `family`
- `roles[]` (`lead`, `reviewer`, `qa`, `dev`, `maintenance_dev`, `docs_dev`, `backend_dev`, or `frontend_dev`)
- optional `sessionId`
- optional `model` (captures the selected model identity string for capability routing and UI display)
- optional top-level `primaryPaneId` and `tmuxSessionName` (tmux pane evidence; binds the terminal pane at register time, so no separate `session_start` is needed — pane coordinates placed inside `metadata` are ignored for binding)

Codex notify startup reads the selected model from that session's rollout before its first registration. Recognized Sol effort labels resolve to the canonical model; unknown model names retain the fallback capability tier. It passes the process-owned tmux pane as top-level `primaryPaneId`, never the focused client's pane. Once live panes are listed, notify validates every `TMUX_PANE` against process ancestry—including an old id absent after renumbering—and overrides a restored stale value; contradictory evidence that cannot be completed yields no pane instead of trusting the environment.

In-session model updates follow [Codex model observation](CONFIGURATION.md#codex-model-observation) without another registration.

Use when:
- a new agent session joins a workspace
- you want the workspace to know which agents are active

Typical startup or rejoin order:
1. Confirm the existing own pane/session identity; `workspace_my_work` is the normal check-in, and `workspace_brief_get` supplies a compact startup brief.
2. On `unbound_caller`, authenticate the existing identity with serving in-pane proof/adopt; do not repeat registration.
3. `agent_register` only when no identity exists and registration is authorized (pass top-level proven pane evidence).
4. `session_start` only for a transport authorized to bind its session; then `workspace_my_work` for the actionable slice. Do not load full `workspace_bootstrap` for a routine check-in.

### `session_start`

Pane-bound startup validates the caller PID against live tmux/process evidence and stores the pane's CLI process. A stale PID from a short-lived shell cannot replace it. A live identity cannot move to another pane merely by reusing its session id; an occupied pane rejects another live identity before session writes. Retire the old owner explicitly before replacement.

For manual Codex startup with missing `TMUX_PANE` and `CODORQ_*`, run `node <Codorq runtime root>/scripts/current-tmux-pane.mjs` locally, then pass its `primaryPaneId` to MCP registration. The read-only probe resolves process ancestry rather than the focused tmux client. Once live panes are listed, it also validates every `TMUX_PANE`, because a restored process may carry either another pane's live id or an old id absent after renumbering. Where a sandbox refuses the whole process table, it walks its own parent chain one process at a time. When it still cannot prove a pane, it prints `primaryPaneId: null` with a `reason` (`process_table_unavailable`, `no_owned_pane` or `tmux_unavailable`) and a `recovery` step, and exits non-zero. For `process_table_unavailable`, retry the same own-pane probe or exact serving mint command through scoped native escalation for process inspection. A shell environment value alone does not authenticate a transport. Never substitute `tmux display-message`, which reports the focused client pane. Keep the canonical agent and session returned by registration.

A pane that moves keeps its stable id while tmux renumbers its coordinates, for example when a pane ahead of it closes. The dispatch sweep re-resolves live bindings by stable pane id and rewrites their stored coordinates, and pane ownership is compared by pane id. So neither the moved agent nor the agent now at its old coordinates is refused as `duplicate_identity`, and no re-registration is needed.

Bind or create a runtime session for an already-registered agent instance.

It also binds the calling MCP transport to that session. `agent_register`, `session_start`,
`identity_adopt`, and `workspace_my_work` with a valid SessionStart `identityProof` are the only
paths that bind a transport: an `agentId` or `actorAgentId` named by itself never
does, because `agentId` is often the subject of the call (for example `agent_brief_get` on a peer).
On an unbound transport no claimed id refreshes liveness, since it cannot be told apart from a peer's. `workspace_my_work` refuses with `unbound_caller` instead of returning a read-only queue that looks like a successful check-in. Fresh Claude callers pass the hook proof as `identityProof`; other callers bind through registration, session start, or `identity_adopt` first.

Every call on a bound transport first rechecks the durable binding. If another transport has taken the identity over (`identity_adopt`), the old transport becomes unbound. If the binding cannot be read at all (for example a database error), that one call is refused with the error text `transport_binding_revalidation_failed: the transport identity could not be revalidated for this request; retry`. The refused call runs no tool, refreshes no liveness and does not rebind the transport. The binding itself is kept, so retrying once the binding can be read again works on the same transport without re-registering.

The HTTP runtime writes an SSE comment (`: keepalive`) every 25 s on an open standalone GET stream. The Claude Code client aborts a stream that stays silent for about six minutes and later opens a new MCP session, and a new session is unbound until the pane re-binds, so an idle agent's next call would be refused `unbound_caller`. The comment carries no event and every SSE client ignores it.

For an unbound check-in without a fresh hook proof, verify the actual current pane and runtime session, use trusted in-pane `identity-proof-mint`, then `identity_adopt` and `workspace_my_work` with `cursor: "full"`. Stop and report a mint refusal. A stable CLI PID or pane does not prove that a new conversation retained its HTTP transport. INFO events `transport-initialized`, `transport-closed`, `transport-identity-bound`, `transport-identity-replaced`, `transport-identity-restored` and `transport-check-in-refused` carry SHA-256 transport fingerprints, never the bearer handle. Replacement records both fingerprints; refusal is not evidence of same-transport loss. `transport-identity-lookup-failed` omits exception text and indicates that a persisted lookup could not establish authority. Existing deployments without these events cannot retroactively prove the transport timeline.


Agent and session ids are visible to every workspace participant, so they are not proof of
identity. `session_start` and `agent_register` refuse with `error: "agent_attach_refused"`, and
change nothing, when they would attach a transport to an existing agent that this transport did not
bind, whether that agent is live or lapsed (`expired`, `transport_dead`): `session_start` naming
that agent or its session id, and `agent_register` naming it as `priorAgentId`/`warmStartFrom` or
passing its session id. The same holds for the identity `agent_register` would reclaim on its own:
a lapsed agent matched by `metadata.displayName` (including a clean-exit resume) or by the pane
passed as `primaryPaneId` is refused the same way. When the caller names nothing and the only match
is a lapsed identity it did not bind, registration mints a fresh agent instead of reclaiming it. An
unclaimed active slot without a session stays claimable. A reconnect must authenticate with
`identity_adopt`: public runtime session, agent and live-pane IDs are not credentials, even when
all match and a prior transport exists. Missing hook proof uses `identity-proof-mint` from inside
the bound pane; it verifies the exact session/live binding and caller process ancestry before
issuing a single-use credential. Pass an actual `%N` value from `$TMUX_PANE`; literal
`${TMUX_PANE}` is refused. The old transport loses write authority only after authenticated
adoption. Refusals return actionable proof or operator-takeover paths. Lapsed identities also use
`identity_adopt`, which revives their runtime session.
A proof may move the same session only after verified old-pane absence and an unoccupied destination; the registering transport can still call `session_start` on its own identity.
A changed hook session id in the bound pane is continuity, not a takeover, when the caller descends
from the process recorded on the identity's session (below the pane's root shell), as when an agent
restarts its conversation inside the same process: the proof re-binds that recorded session, with
no approval and no new identity. A takeover whose incumbent process is the caller's own refuses
with that proof path and never asks the caller to close its own pane; any other refusal names the
incumbent's pane.

Important inputs:
- `agentId`
- `workspaceId`
- optional `sessionId`
- optional `hostId`
- optional `pid`
- optional `detail`: `compact` (default) returns only addressable session identity and terminal
  coordinates; `full` returns timestamps and complete stored session metadata

Use when:
- a live terminal or harness session becomes addressable
- you want later runtime control-plane work to know which session belongs to which agent

### Codex hook registration versus MCP binding

Notify startup may create a **new** agent row before the first MCP check-in. A resolver's "existing agent" wording reports that row, not an older identity adoption. `unbound_caller` means the current MCP transport has not authenticated that identity; it is not a reason to register again.

For the exact own identity/session supplied by supported startup or recovery evidence, run the serving CLI's `identity-proof-mint` command from your own tool shell, then MCP `identity_adopt` with its single-use proof and `workspace_my_work` with `cursor: "full"`. A helper `primaryPaneId: null` is not the mint result. If `ps` inspection is sandbox-denied, retry the same own-pane probe/mint through scoped native escalation. A readable parent chain outside the pane remains a real refusal: recover inside the actual pane or investigate that conversation's client/tool-executor ancestry; `codex --no-daemon` alone does not establish recovery. Never infer authority from a focused pane, public IDs or environment alone; never save proof tokens. Report exact mint refusal codes rather than requesting a new pane or registering a duplicate.

All manual Codorq Codex panes, including the first, currently use `--no-daemon`. The [Codex daemon](CONFIGURATION.md#codex-notify-and-the-shared-app-server-daemon) is separate from the shared Codorq runtime; no first-pane exception applies.

### `session_heartbeat`

Send a cheap liveness update for one runtime session.

Important inputs:
- `sessionId`
- `agentId`
- optional `pid`

Use when:
- keeping a live runtime session marked as active
- updating session liveness without doing heavy durable work

### `session_plan_attach`

Build a terminal-provider attach plan (e.g. WezTerm) for an existing runtime session without executing it. Returns the `argv`/`env` that would open or focus a GUI window attached to the session's tmux container.

Important inputs:
- `sessionId`
- optional `preferExisting` (default `true`)
- optional `hostKind` (`local` | `wsl`), `wslDistro`, `windowLabel`, `workspaceCwd`, `env`

Use when:
- the operator or runtime wants to preview the attach command before launching a window

### `session_attach`

Build and execute a terminal-provider attach plan for an existing runtime session. Verifies the tmux session is alive, focuses an existing pane when `preferExisting` matches a window, otherwise spawns a fresh GUI window.

Important inputs:
- `sessionId`
- optional `preferExisting`, `hostKind`, `wslDistro`, `windowLabel`, `workspaceCwd`, `env`

Returns the executed command and one launch state: `focused`, `spawned`, `missing`, or `launch_failed`.

### Startup Shortcuts

- `start codorq` should be interpreted as startup/rejoin intent, not a plain refresh.
- `c` should be interpreted as a lightweight refresh (`workspace_my_work`) only when identity is already established.
- If Codorq MCP tools (`mcp__codorq__*`) are missing from the agent tool list, the agent should first attempt supported tool discovery or tool-list hydration, then retry `workspace_my_work` or `agent_register`. If hydration fails, it should report the tooling problem and stop.
- On `c`: if `myInProgress` exists, resume immediately; if not and `assignedToMe` contains `ready` work assigned to the agent, move it to `in_progress` and start without waiting for extra confirmation.
- Do not replace a normal `c` with `npm run dev -- c`, direct HTTP MCP calls, raw SQL, raw socket calls, or local CLI recovery. Those are only fallback/operator recovery paths after supported MCP hydration/retry fails.
- Manual registration prompt example: "I am acting as dev and reviewer. Please register me with those roles in the sample-workspace workspace."

### Channel Posting

Channels are a persistent message store and attention surface for agents (consumed via MCP, e.g. `workspace_my_work.channelAttention`) and a live transport for the operator UI and terminal push (via the socket / SSE layer). Messages remain available through the workspace channel history.

- Use MCP `channel_post` for workspace and agent coordination.
- Do not treat local CLI `channel-post` against the channel socket (by default `${CODORQ_DIR}/codorq-channel.sock`; `/tmp` only as an explicit `--socket` override) as the normal control-plane path for agents.
- Do not start `channel-server` from an agent session as a workaround when posting fails.
- This restriction is for Codorq-backed agent sessions during normal coordination, not for operator debugging or local runtime development.
- For operator debugging or side-by-side local runtimes, keep the socket explicit with `--socket <path>` or `CODORQ_CHANNEL_SOCKET=<path>`. On native Windows, use a named pipe such as `\\.\pipe\codorq`; on WSL 2, keep the runtime and agents in the same distro and use the Unix socket path. `channel_post` failures should report the resolved socket path, selection source, and recovery command.
- Use tmux for one concrete pane's stdin/stdout recovery. Durable task records and task tools own assignments and executable queues; channels carry supplemental coordination, decisions and discoverable message history. Channel posts do not create executable assignments or prove pickup. See [Tmux Operator Cheat Sheet](TMUX_OPERATOR_CHEATSHEET.md).

### `channel_post`

Post a message to a channel. Use topic `workspace/{workspaceId}/agent/{agentId}` for direct instructions to one agent, or `workspace/{workspaceId}/lead` / `workspace/{workspaceId}/instructions` for coordination.

Important inputs:
- `topic`
- `message`
- optional `sender`, `workspaceId`, `metadata`

Use when:
- routing attention, handovers, or short coordination signals through the durable channel store (see the Channel Posting notes above)

Fails closed on a direct `workspace/{workspaceId}/agent/{agentId}` topic: both `workspaceId` and `agentId` are resolved against the live roster before anything is posted. An unknown workspace, an unknown or expired agent, or a workspace id that looks like a list id (`workspace-{id}`) reused as the topic's workspace segment is rejected with a specific reason instead of a misleading success; nothing is written and nothing is delivered. Role, lead, and broadcast topics are not agent-resolved this way and remain unaffected.

A successful post's receipt distinguishes four separate facts, and only the first is ever guaranteed:
- **persisted**: the message was durably appended to the channel store (`messageId`, always true on success).
- **target-resolved**: for a direct agent topic, the canonical workspace id and the recipient's display name were confirmed to exist (`workspaceId`, `target`).
- **live-delivery-possible**: whether the recipient's session is currently live enough to receive the message as a live push (`target.liveDeliveryPossible`), as opposed to only picking it up later via `channel_read` or `workspace_my_work.channelAttention` polling.
- **acknowledged**: never claimed by this receipt (`acknowledgedByRecipient` is always `false`). A recipient consuming the message is a separate, later fact this tool does not observe.

The operator UI's post form (`/api/channels/post`) applies the same resolution and returns the same receipt shape. A post with `type: "instruction"` in its body is stored with `metadata.type: "instruction"` (the only accepted value), so a directly addressed operator instruction ranks first in `channelAttention`.

### `channel_read`

Read full, untruncated channel messages for a workspace. Results are bounded and use a file-ref envelope when oversized.

Important inputs:
- `workspaceId`
- optional `topic` (exact topic; when omitted, reads `workspace/{workspaceId}/*` topics)
- optional `limit` (default 50, max 200), `before` (ISO timestamp), `cursor` (from an earlier `channel_read` result)

Use when:
- `workspace_my_work.channelAttention` shows a truncated instruction or handover and you need the complete text
- reconstructing a coordination thread on the lead or agent topic without opening the raw socket or the JSONL history

### `agent_unregister`

Remove an agent instance from the active workspace roster.

Authorization: the caller is the agent bound to this MCP transport by `agent_register` or
`session_start`, never the `agentId` argument. An agent may unregister itself; only the workspace
lead may unregister another agent. Anything else is refused with `agent_unregister refused
(<reason>)` and changes nothing.

Use when:
- a session ends
- hooks are cleaning up on exit

### `agent_update`

Update metadata for one active agent instance, such as its current model, effort level, roles, or activity state.

Important inputs:
- `agentId`
- optional `model`, `effortLevel` (alias `effort`), `roles[]`
- optional `metadata.activityState` (`waiting_for_human` | `blocked` | `idle` | `active`) with `activityReason` / `waitingForHumanReason` / `blockedReason`
- optional `detail`: `compact` (default) returns current identity, roles, liveness, model, and
  activity state; `full` returns the complete agent record and metadata

Authorization: the caller is the agent bound to this MCP transport by `agent_register` or
`session_start`, never the `agentId` argument. An agent may update itself; only the workspace lead
may update another agent. Adding the `lead` role is refused for every MCP caller: the operator
grants it from the web UI agent inspector or with `npm run dev -- agent-update --id <agentId>
--roles <csv>`. Keeping or dropping an existing `lead` role is allowed. A refusal reads
`agent_update refused (<reason>)` with `unbound_caller`, `cross_workspace`, `not_self_or_lead` or
`lead_role_grant`, and changes nothing.

Use when:
- the selected model changes mid-session
- an agent needs to publish a waiting/blocked/idle activity state

### `agent_capacity_report`

Submit provider output an agent believes is a quota or spend-limit refusal.

Important inputs:
- `agentId`
- `output`: verbatim provider output

A self-report never creates provider-capacity state: the caller controls the text and is
self-interested. The runtime writes a suppression only when it observes a real refusal in a pane it
owns. The response's `nextStep` tells the agent to report a genuine limit to the lead or operator.

### `agent_capacity_clear`

Lift a durable provider-capacity suppression for one agent and its provider family so automated
wakes resume.

Important inputs:
- `agentId`: the suppressed agent

Authorization:
- The caller is the verified MCP transport occupant, never the `agentId` argument.
- Only the workspace lead may clear over MCP. An unbound or argument-inferred transport is refused
  `unbound_caller`, a caller from another workspace `cross_workspace`, and any other agent,
  including the suppressed agent itself, `not_lead`. A refusal changes nothing.
- The operator clears from the Cockpit (the agent row's Resume action or the attention rail).

### `workspace_bootstrap`

Load the main execution context for one workspace.

Use the default form for compact startup identity and task queue context:
- workspace identity
- current agent identity
- current lead identity
- assigned, in-progress, blocked, and role-matched ready task summaries

Use `detail:"full"` or explicit sections only when you need heavy detail such as agents, workspace brief, role/agent briefs, reviews, QA history, consistency checks, memory digests, preferences, or execution summaries.

For a normal `c` check-in, prefer `workspace_my_work`; it is the actionable refresh surface.

### `workspace_brief_get`

Load one short generated workspace brief.

Use when:
- an agent is starting or resuming work
- the operator wants a compact startup summary
- you want the short version before opening the full workspace state

### `workspace_my_work`

Get a compact, agent-specific work queue with role-prioritized task slices. This is the primary refresh surface for a `c` check-in.

Important inputs:
- `workspaceId`
- `agentId`
- optional `identityProof` from a fresh Claude SessionStart hook or an in-pane Codex bootstrap; when the transport is unbound,
  the call atomically consumes this single-use proof, binds to the hook-established runtime
  session, and returns work only after the binding succeeds
- optional `detail` (`compact` | `full`)
- optional `channelLimit`, `includeRecentResults`
- optional `cursor` and `acknowledgeCursor` (delta check-ins, below)
- optional `responseMode` (`receipt` | `inline` | `file-ref`), see Quiet receipts below

Returns `assignedToMe`, `myInProgress`, `readyForMyRoles` (per-role ready/review queues), `channelAttention`, `inbox` (below), and, for leads, `leadView`.
The result also includes `operatorOutputReminder`, a short naming rule repeated in every delivery mode for existing sessions; available task titles and the requesting agent's `displayName` remain separate fields.

An unbound call without a valid proof is an error, not a read-only success. If a fresh Claude hook
printed no proof, run `identity-proof-mint` inside the same bound pane with the exact hook runtime
session and resolved live pane, then use `identity_adopt`. The trusted mint verifies pane origin;
HTTP callers repeating public IDs cannot rebind. Otherwise use the operator-takeover path; do not register a
sibling identity. A transport already bound to a different live agent returns `identity_conflict`
and never consumes the target proof.

#### Quiet receipts (`responseMode`)

`responseMode` decides how a result reaches the caller. It is opt-in: **omit it and the response is exactly what it is today**, so existing integrations are unaffected during migration.

| Mode | Returns | Use it for |
|------|---------|------------|
| *(omitted)* | Current behaviour: the compact or full payload inline, spilling to a `file-ref` envelope above the response budget | Everything, until a caller opts in |
| `receipt` | A bounded semantic receipt — headline, naming reminder, explicit counts, bounded top rows, and `refs` naming the concrete follow-up calls — while the full payload is stored as durable evidence off the transcript | Routine check-ins, where the decision is "is there anything for me" rather than "show me every row" |
| `inline` | The whole payload, skipping the size budget | Diagnosis, when you need the untruncated result |
| `file-ref` | The existing overflow envelope | Callers that already handle a cached payload path |

A receipt states zero explicitly (`0 assigned` is an answer; a missing field is not) and marks truncation: `topRowsComplete: false` means the rows shown are a bounded sample, never a silent cut.

**A receipt is bounded, and says so.** Every receipt reports its own `receiptBytes`, measured on the serialized envelope, and is held under a hard ceiling of 2,000 bytes. When rows would breach it, their free text is clipped first and then whole rows are dropped, `topRowsComplete` flips to `false` and `truncatedForCeiling` is set — the counts, headline and delta flags are never sacrificed, because those are the parts a caller decides on. Without this a single long task title could return a 400 KB "compact" receipt.

**A receipt never makes a response bigger.** It carries fixed overhead — identity, timestamps, expiry, the evidence handle — and on a small response that overhead exceeds the response. Measured: an unchanged check-in is already 264 bytes, and a board that spills to `file-ref` returns 222. In those cases receipt mode silently declines and you get the ordinary response instead, so asking for a receipt can never cost you bytes. Reductions are therefore concentrated where payloads are actually large: 74% on a mid-work check-in with a delta page, 69% on a lead sweep, 63% aggregate across the measured flows.

**Delta signals survive.** `noChange`, `changed`, and `moreChanges` are carried on the receipt, because a caller that cannot see them stops early on a longer delta or cannot tell an unchanged check-in from a same-count material change. A response with `cursorExpired` or `fullResyncRequired` is never summarised at all: it is answered with a full baseline and the caller is required to resync from it, so a summary would withhold exactly the snapshot the resync depends on.

**Receipt mode never hides a problem.** A response that fails, is refused, carries warnings, or asks the caller to reconnect is returned in full regardless of the requested mode — those are the responses an agent most needs to read, and they are also the smallest, so summarising them would be all cost and no saving.

**Evidence.** Every receipt carries `evidence` with an opaque `payloadId`, the tool name, the byte count, and an expiry. The full payload is written to the private `payload-cache` under `CODORQ_DIR` with owner-only permissions before the receipt is returned, so compact mode cannot lose evidence. A call that declines to issue a receipt writes nothing. The handle is deliberately opaque: a remote MCP client never receives a local absolute path. Retention follows the existing payload cache — `CODORQ_MCP_PAYLOAD_TTL_SECONDS` (default 24h), swept on the same schedule as `file-ref` payloads. Redaction is unchanged, because the evidence is the same payload the tool would otherwise have returned inline; it passes the same boundary before it is serialized.

There is deliberately **no generic receipt-fetch tool**. To see more, re-read authoritative state through the bounded call the receipt's `refs` names (for this tool, `workspace_my_work` with `detail: "full"`), rather than fetching a cached snapshot that may since have gone stale.

#### Check-in inbox

`channelAttention` is a prioritized sample of recent traffic: at most 20 rows per topic, a 4h/24h
freshness window and five rows in compact detail. It is a hint, not a delivery guarantee. `inbox` is
the delivery guarantee: every message on the agent's topics (`human`, `tasks`, `instructions`,
`lead`, its own `agent/<id>` topic, each `role/<role>` topic and the global topics) that is relevant
to it, including the runtime's task-status notices, stays in the inbox until the agent explicitly
acknowledges it. Own posts and the runtime's echoes of the agent's own writes are excluded.

- Both stores are read directly: runtime notices in the messages table (SQLite and PostgreSQL
  alike) and channel-persisted posts in the daily channel-events files, the days retention has
  moved into `channel-events/archive/` included. Each store is read in arrival order from the
  agent's durable frontier (the messages-table rowid and the channel file position), never from
  a newest-N window, so an old unacknowledged row cannot be pushed out of reach by newer or
  irrelevant traffic, by archival or by a clock set back: the channel server never publishes a
  timestamp older than its last one nor inside an archived day, so a daily file is never
  appended to once a newer day's file exists and never recreated under an archived name, and a
  row stored later with an older timestamp is still delivered. The frontier's file is resumed at
  the acknowledged byte offset, read in chunks and only as far as the call's allowance.
- Items carry a stable `id` (the channel `messageId`, or `db:<rowid>` for messages-table rows),
  `topic`, `sender`, `timestamp`, `message`, `eventType`/`eventTaskId`/`eventStatus` when the
  message carries them, and `priority`. Within a page items are ordered by stored time.
  Equal-time database notices use numeric database ID order; channel-file positions retain their existing padded position order.
- A page holds 5 items in compact detail and 20 in full. `pendingCount` counts everything still
  unacknowledged, the pages already delivered without an acknowledgement included, so paging
  alone never lowers it; `hasMore` says rows remain after this page, still to be delivered or
  still to be examined. Call again with `cursor: nextCursor` for the next page. One call examines
  at most 500 rows per store, whatever their topic, counted from the acknowledgement; an empty
  page with `hasMore` means that allowance went to other agents' traffic and the next page
  continues past it. `scanTruncated` marks a spent allowance, `pendingCount` is then a lower
  bound and paging continues from where the scan stopped.
- Two rows are one item only when they carry the same channel `messageId`, the one identity a
  publication keeps across topics. Equal text, equal time or an equal `metadata.signature` (the
  runtime's wake fingerprint, which omits the task) never collapse rows: two independently posted
  messages with identical text are two items.
- Compact detail clips long bodies and marks them `truncated: true`; the service and `detail:
  "full"` carry the complete text for every store, so a clipped messages-table notice is read in
  full with `workspace_my_work` at the same cursor and `detail: "full"` (a file-ref envelope bounds
  an oversized page). `channel_read` serves channel-persisted rows only. Internal check-in and
  instruction attention and lead wake fingerprints combine database notices on both engines with
  optional file-only posts; metadata-only wake dedupe/stall checks read the database directly.
  Display dedupe in these sampled histories does not deduplicate delivery or advance inbox ACKs.
  Clipping, compaction,
  receipt or file-ref delivery never acknowledges.
- `nextCursor` carries the frontier after the delivered page: a page is always a prefix of each
  store's unacknowledged rows, so the cursor never passes an undelivered item. Passing it as
  `acknowledgeCursor` acknowledges exactly what was delivered (and the ledger events the response
  showed). Items stay pending, and are delivered again, until that explicit acknowledgement.
- The acknowledgement only moves forward, inside the storage statement: a late older cursor, a
  concurrent check-in or a cursor without an inbox position can never move it back.
- `cursor: "full"`, a refused or expired cursor, a reconnect or a compaction restart the inbox from
  the durable acknowledgement: they consume nothing. A lead's server-remembered cursor carries the
  task-snapshot position only, so an omitted-cursor read after a receipt or file-ref replays the
  inbox from the acknowledgement instead of continuing past a page nobody read.
- A receipt (`responseMode: "receipt"`) reports `inboxPendingCount` and withholds `nextCursor`
  while anything is pending, because a caller cannot acknowledge bodies it has not read.

Check-in rule: drain the inbox while `hasMore`, act on or durably disposition each item, then
acknowledge. Never report "no messages" from `channelAttention` alone.

#### Delta check-ins

Every response carries a `nextCursor`, an opaque position in the workspace's durable event
ledger bound to the calling agent identity and workspace. Passing it back as `cursor` on the
next call returns a delta instead of a snapshot:

- Rows changed since the cursor travel in full. Rows that did not change travel as ids in the
  matching `*UnchangedIds` field (`readyForMyRolesUnchangedIds.<role>`, `openFindingsUnchangedIds`,
  `recentResultsUnchangedIds`, `myBlockedUnchangedIds`, and the `leadView` equivalents). A row that
  appears in neither place has left that queue; clear it from local state.
- `changesSinceLastCheck` lists the ordered ledger events behind the delta (`sequence`, `type`
  such as `tasks.update`, `taskId`, the task `status`, `createdAt`). Removals and status
  transitions are visible here even when the row is no longer in any queue. Agent rows
  (`agent_instances.insert`, `agent_instances.update`) carry the `agentId` they belong to: one
  registration normally records an insert followed by an update (the session binding), so several
  panes registering at the same moment show as distinct ids, not as a duplicate of the caller.
- `noChange: true` means nothing moved. `assignedToMe` and `myInProgress` are still sent whole on
  every response, so a caller that lost its local state still sees what it must act on.
- `moreChanges: true` means the event page was cut at 100 events: that response is a complete
  snapshot (nothing is moved into `*UnchangedIds`), `nextCursor` stops at the last returned event,
  and the caller should call again right away for the rest.
- Totals (`readyForMyRolesCount`, `openFindingsTotal`, ...) always describe the whole queue.
- A cursor minted for another agent or workspace, or one that cannot be decoded, is answered with a
  complete snapshot flagged `cursorExpired: true` and `fullResyncRequired: true`.
- `cursor: "full"` forces a complete snapshot through the same contract (fresh `nextCursor`, no
  expiry flag). Use it at startup, after a context compaction, and whenever accumulated deltas look
  inconsistent with what you observe.
- A baseline (no cursor, `cursor: "full"`, or a refused cursor) anchors `nextCursor` at the ledger
  head, since the complete snapshot already reflects everything recorded so far; its
  `changesSinceLastCheck` is informational recent history (the newest page since the agent's
  durable acknowledgement) and its `noChange` says whether that history is empty.
- `acknowledgeCursor` records the durable position the agent has processed: the ledger position,
  which only shapes that informational history, and the inbox position, which releases the
  acknowledged inbox items. It is optional, and nothing else advances either position.

A lead does not have to thread the cursor by hand: when a lead omits `cursor`, the MCP server
reuses the `nextCursor` it last handed that agent. That memory is dropped on every session boundary
(`agent_register`, `session_start`, `agent_unregister`) and expires ten minutes after the last
baseline, so an omitted cursor yields a full snapshot on a new runtime session and at least every
ten minutes, and a delta in between. Worker, reviewer and QA callers always receive a complete
snapshot unless they pass a cursor explicitly, because their pull queues (`readyForMyRoles`) are
what they claim from. Acknowledgement is never inferred: only an explicit `acknowledgeCursor`
advances the durable position. The ledger keeps seven days of events; every baseline prunes
older rows.

`leadView.releaseProgress` reconciles every active release (up to three, by rank) for the lead before its own queue. Each release row gives `leafTotal` and `leafDone` (summary containers and cancelled tasks are not leaves), `stalled` (open leaves and nothing in `in_progress`, `review_in_progress` or `qa_in_progress`), stage `counts` with up to three `taskIds` each (`tested`, `rework`, `review`, `qa`, `readyClaimable`, `notOpted` for ready work outside the release execution policy, `blocked`, `operatorHeld`, `draft`, `active`), and one `next` action with `kind`, `taskId`, `owner` and `reason`. The next action follows delivery order: tested work first (`deliver_tested` with the integration queue blocker or gate, or `close_non_git`), then rework, review, QA, claimable ready work, selective opt-in, blockers, drafts and operator gates. When the scheduler refused every candidate for separation of duties or role, the owner is the lead. The block also lists the idle fleet (`idleAgents`, `idleAgentTotal`, `idleByRole`). Compact detail carries it as `leadDelivery.releaseFirst` with `idleAgents` and `idleByRole`, placed before `assignedToMe`, and the quiet receipt headline names a stalled release and its next action. It is a projection: it claims, routes and releases nothing, and every existing guard still decides.

`leadView.strandedPanes[]` reports lost fleet capacity: a pane that is present in tmux and still running an agent CLI while the identity bound to it has expired. Each item names the pane coordinates, the agent id, and what is running there. Recovery starts with an in-pane `identity-proof-mint` and `identity_adopt`; only an `identity_continuity_unrecoverable` result permits exactly one replacement registration. A pane sitting at a shell prompt is a dead agent, not a stranded one, and never appears here.

After a machine crash or tmux restore, call `workspace_my_work` for each identity from
its own recovered pane and use the lead view as one input to the required
[post-crash recovery sweep](TMUX_OPERATOR_CHEATSHEET.md#recover-after-a-machine-crash-or-tmux-restore).
The lead should not register another pane through the lead's MCP transport. After any
assignment recovery, re-read the task and verify the actual `assignedAgentId`; a
recovery receipt or pane title is not authoritative by itself.

Use `workspace_idle_report` for the corresponding fleet-level dispatchability check:
`idleAgents` are live available capacity, `busyAgents` are live occupied agents, and
`nonDispatchableDiagnostics` explains why another registered identity is excluded
from routing. `suggestedPairings` remains advisory; it is not assignment evidence.

Use when:
- an agent runs a routine `c` check-in
- you want the actionable slice without the heavier `workspace_bootstrap` payload

### `summary_task_brief_get`

Read the living brief for a summary task.

The living brief is a lead-maintained narrative capturing context, plan, progress, workstreams, decisions, and risks for the active summary task. It is included in `workspace_brief_get` output when present.

### `summary_task_brief_update`

Update the living brief for a summary task.

Typically maintained by the lead agent to keep a concise, up-to-date narrative. The brief replaces the previous version entirely (not appended). If no workflow state exists yet, first call `summary_workflow_start`.

### `summary_workflow_start`

Start or recover the structured workflow gate for an existing summary task.

`summary_workflow_start`, `summary_workflow_approve` and `summary_workflow_release` require the actual current workspace lead on a verified MCP transport. The caller must be active or idle in that workspace and hold its lead slot and role. A replaced transport, public `actorAgentId`, `actor: "human"`, or lead role alone grants no authority. A supplied `actorAgentId` must match the verified caller; audit attribution uses that caller even if an `actor` label is supplied. The tools reject unsupported arguments and workspace moves.

Each tool writes only its workflow fields and audit data. Existing owner, namespace, holds and unrelated protected metadata remain intact, including a `capabilityFloorOverride` authorized by a prior lead. Actual override or protected floor changes still require the existing guarded `task_update` path; workflow tools do not accept a metadata patch.

Use this from MCP-only lead sessions before updating the living brief or dispatching executable child tasks. It creates or updates the typed workflow row and keeps task metadata in sync with the workflow state.

### `summary_workflow_approve`

Approve the plan for a delivery summary workflow.

Use after the operator or lead has accepted the plan and before releasing execution.

### `summary_workflow_release`

Release an approved delivery summary workflow into execution.

Use after `summary_workflow_approve`; do not replace this gate with channel-only kickoff messages.

Release, whether through this tool or the operator UI's release execution, also releases the children planned under the summary so far: each never-started `ready` child with `parentSummaryTaskId` and no approval of its own gets `executionReady: true`, `planStatus: approved` and `phase: execution`, so the scheduler may dispatch it. A child held with `executionReady: false` keeps its hold, and a child created after the release needs its own approval. The result lists `releasedChildTaskIds` and any `refusedChildReleases`; one refused child does not stop the others, and releasing again picks up whatever is still pending.

### `role_brief_get`

Load one short generated brief for a specific role inside a workspace.

Use when:
- a lead wants the lead-specific startup lens
- a reviewer wants the review-specific startup lens
- QA wants the validation-specific startup lens
- a developer wants the implementation-specific startup lens, including `maintenance_dev` upkeep or `docs_dev` documentation work

OpenCode notes:
- `family=opencode` is optional. Native OpenCode TUI plus Codorq MCP is the supported interactive path.
- The recommended local smoke model format is provider-qualified, for example `ollama/qwen3-coder:30b-a3b`.
- Missing OpenCode/Ollama in preflight is an optional-disabled state, not a failure for Codex, Claude, or Antigravity.
- Generated terminal launch commands default to the native `opencode` TUI (`openCodeMode` omitted or `native-tui`). A native-TUI identity with a live pane binding (registered with its `$TMUX_PANE`) receives scheduler wakes and `workspace_agent_prompt` pushes when its screen is idle; the TUI footer is read first, so a running turn defers as `target_busy_agent_work_visible`, a modal dialog refuses as `opencode_tui_pending_operator_decision`, and an unreadable screen refuses as `opencode_tui_state_unknown`. A headless native-TUI identity (no live binding) stays attention-only and is refused with `opencode_native_tui_attention_only`.
- A roster entry may set `openCodeMode: "linear"` for the experimental linear adapter (`opencode serve` plus repeated `opencode run --attach --session`). It persists the exact OpenCode session id separately from Codorq agent/runtime identity, bounds each attached turn, coalesces repeated generic wakes, and marks the agent non-dispatchable on timeout/failure until a prompt succeeds in the preserved session. It is optional legacy capability for bounded automated runs, not a release requirement.
- OpenCode context-window telemetry is currently uncalibrated, so automatic compact/clear stays disabled for OpenCode. The linear adapter reports `contextManagementStatus: "unmanaged"`; the native TUI reports no context telemetry.

### `codorq_capabilities`

Source reference for optional MCP tool profiles. Verify profile availability on the installation you operate before configuring a client. It is listed and answered only in a session opened with `?profile=<id>` or `codorq mcp --profile <id>`. A `legacy-full` session neither lists nor serves it and keeps returning `Unknown tool`.

- Input is closed: `{ cursor?, limit? (1..50, default 20), includeSchemas? }`. Any other key fails as `invalid_capabilities_input`.
- The result is `{ contractVersion, profiles, tools: [{ name, profile, inputSchema? }], nextCursor? }`: the session profile's own tools in manifest order, this one included. A cursor is bound to that profile; one from another profile, or past the end, fails as `invalid_cursor`.
- Static metadata only: no descriptions, actor, workspace, credential, hold or host state. The call is answered before any session, identity or liveness work. Listing a tool grants nothing; every other call keeps its own authorization.

### `workspace_consistency_check`

Run deterministic workspace consistency checks for a workspace.

Use when:
- the operator wants to verify that workflow state is internally coherent
- a lead wants to catch plan/QA/findings mismatches early
- an agent wants one explicit consistency pass before trusting startup briefs

Current checks cover:
- workflow gate mismatches
- review/QA/task state mismatches
- execution phase without a live lead session
- running execution plans without active execution participants
- duplicate active memory keys inside the same workspace scope
- stale workflow roster slot assignments
- conflicting durable memory claims for the same topic

## Memory Scope Note

For a user-facing summary of current memory capabilities and limitations, see [Memory Status](MEMORY_STATUS.md).

Canonical memory scopes are:
- `repo`
- `global`
- `preferences`
- `insights`
- `lessons`
- `session`
- `collaboration`

For agent ergonomics, MCP input also accepts `user` as an alias for `preferences`.
Stored values remain canonicalized to `preferences`.

### `memory_consistency_check`

Deprecated alias for `workspace_consistency_check`.

Use when:
- older prompts or tooling still call the previous name

### `agent_brief_get`

Load one short generated brief for a specific agent instance inside a workspace.

Use when:
- a registered agent wants a personal startup summary
- you want assigned work, actionable work, and relevant signals in one short packet
- the operator wants to inspect what one agent should focus on next

### `workspace_claim_lead`

Claim or assign lead responsibility for a workspace.

Requires a bound MCP transport whose verified occupant is an active or idle agent in `workspaceId`. An explicit `actorAgentId` only confirms that occupant; unbound, revoked, replaced, or mismatching callers are refused.

Use when:
- no valid lead exists
- a human wants to make one participant the lead
- leadership must be transferred

### `workspace_clear_lead`

Clear the lead assignment.

Requires a bound MCP transport whose verified occupant is an active or idle agent in `workspaceId`. An explicit `actorAgentId` only confirms that occupant; unbound, revoked, replaced, or mismatching callers are refused.

Use when:
- the lead is stale
- a human wants to force reassignment

### `workspace_resolve_by_path`

Resolve a workspace id from a filesystem project path.

Important inputs:
- `projectPath`

Use when:
- a session needs to discover which workspace owns the current working directory

The most specific registered path wins. When several active workspaces register that same path,
the one whose primary path it is wins, then the one whose primary path contains the project path;
a remaining tie returns `ok: false` with `ambiguousWorkspaceIds` instead of a guessed workspace.
Plain `c`, `codex-bootstrap` (`reason: "workspace_path_ambiguous"`) and the Claude SessionStart
hooks stop on that outcome without registering: an inherited `CODORQ_WORKSPACE_ID` or hook-payload
workspace is a hint and does not choose between the candidates. Pass the workspace explicitly.

### `workspace_set_status`

Set the operational status of a workspace: `active`, `idle`, `paused`, `draining`, or `archived`. Use `paused` or `draining` to stop new task claims.

Important inputs:
- `workspaceId`
- `status`

Use when:
- the operator wants to quiesce a workspace before maintenance or shutdown

Every status change is recorded in the audit log with the calling agent.

### `operator_hold_set`

Start an operator hold. A hold is its own record: it never rewrites workspace status, family policy, a family pause, an agent pause or a release hold, so ending it cannot clear any of those.

Important inputs:
- `scope`: `runtime` (every workspace, including ones created later) or `workspace`
- `workspaceId`: required for `workspace` scope
- `families`: optional list of agent families; omit to hold every family
- `reason`, `expiresAt` (optional future ISO timestamp; the hold ends itself then)

Behavior:
- a hold starts `draining`: no new task claims, dispatch assignments or new-work wakes for the held scope and families, checked at selection and again at final send
- work an agent already owns (`in_progress`, `review_in_progress`, `qa_in_progress`) may still be woken and finish to a safe handoff; busy-pane and draft protections are unchanged
- the hold becomes `paused` once nothing it covers is in flight; a paused hold refuses every automated wake
- drain counts use canonical namespace-bound task lists of non-archived workspaces, including idle, paused and draining workspaces. Runtime holds cover all such workspaces across namespaces; group holds retain cross-namespace membership. Archived workspaces, orphan or standalone lists and lists with the wrong workspace namespace do not keep a drain open. The task list determines workspace membership even if task metadata is missing or labels another workspace. Family filtering still counts an unknown assignee family conservatively.
- a legacy `workspace_set_status` pause or drain keeps its own stricter rule and composes with holds

Authority: over MCP, only the bound lead of a workspace may set or end that workspace's hold. A runtime hold pauses every workspace, so it is operator-only: no agent can start one or lift one the operator set. The operator uses the HTTP API (`POST /api/operator/holds` with the `x-codorq-operator: true` header) or the CLI (`codorq operator-hold-set`).

Group scope: `scope: "group"` with `groupId` holds every workspace that is currently a member of that operator-managed group (see `workspace_group_list`). Membership is read when the hold is resolved, so a workspace added later is covered and a removed one is not. Group holds are operator-only, like runtime holds; an archived group cannot be held, and a group with an active hold cannot be archived.

### `workspace_group_list`

List operator-managed workspace groups with their member workspace ids (`includeArchived: true` adds archived groups). A group is a collection of workspaces used to scope operator holds; it is not the namespace, which stays the data-isolation partition a workspace lives in, and a workspace may belong to several groups. Read-only for agents. The operator manages groups over HTTP (`GET/POST /api/workspace-groups`, `POST /api/workspace-groups/<id>/rename|archive|restore|members/add|members/remove` with the `x-codorq-operator: true` header) or the CLI (`codorq workspace-group-create|rename|archive|restore|add|remove|list`). Archiving deletes nothing and is refused while the group has an active hold.

### `operator_hold_end`

Resume by ending exactly one hold (`holdId`). Every other hold, the workspace status and family policy stay as they were; pending work resumes through ordinary eligibility. Same authority as `operator_hold_set`. HTTP: `POST /api/operator/holds/<id>/end`; CLI: `codorq operator-hold-end --id <id>`.

### `operator_hold_list`

List holds with `state` and the `inFlight` count a draining hold is still waiting for. `includeEnded: true` adds resumed and expired holds. Readable by any caller; HTTP `GET /api/operator/holds`; CLI `codorq operator-hold-list`.

### `workspace_idle_report`

The lead's `leadWakeBackoff.durableDecision` reads the latest decision for that workspace and current lead from durable scheduler records, independently of the report service's process. It includes the agent, timestamp, target, kind, outcome and reason. `attention_only` records a durable notification without terminal submission. `terminal_delivery_recorded` is distinct from agent acknowledgement: `terminalSubmission` is `verified` only when verification was recorded, and `unknown` for historical records without that evidence. Suppressed decisions report `not_attempted`. No decision means evidence is unavailable, not that no wake occurred. `runtimeStateAvailable: false` means process-local `lastDecision` and backoff state are unavailable; displayed default backoff values are not authoritative scheduler history.

`leadWakeBackoff.cadence` is a read-only snapshot of the slot for the exact current workspace lead and active runtime session. It reports `present` with a bounded state/reason class, capped ages and domain-separated correlations, `absent` only after a successful exact-scope read with no slot, or `unknown` when the workspace, lead, session, state or read cannot be verified. It does not prove terminal submission or acknowledgement and does not record pre-check-in context or establish crash-safe capture. The MCP compact summary includes this field as `leadWakeCadence` so it remains visible when the full report is returned by reference.

Report live idle agents, actionable work, and advisory pairings for one workspace. `actionableTasks` is bucketed by status: `ready`, `ready_for_review`, `ready_for_qa`, and `changes_required` (reopened work owed back to an implementer, kept in its own bucket so the lead can see who owes the fix).

The `wakeDelivery` summary counts **both** scheduler-initiated wakes and `workspace_agent_prompt`-initiated prompt deliveries. Every attempt (sent or refused) is recorded so that `attempted` accurately reflects the total number of wake attempts in the reporting window. A refusal carries its `reasonCode` (e.g. `user_input_present`, `target_busy_agent_work_visible`) and these codes are aggregated in the `reasonCodes` map. Immediately before any terminal write, every wake refuses a pane that shows a native decision dialog (a numbered `1.`/`2.` choice list with no other input line, such as a Claude permission prompt) as `target_native_decision_dialog`, so a wake never answers the dialog. Queued lead attention is not refused by the occupation re-read when the lead holds its own active task, whichever binding reason reached the lead pane; the busy, input and dialog guards still apply. Because it skips that re-read, lead attention is delivered only into a positively recognised idle composer: a failed probe, a blank capture or an unrecognised frame refuses as `target_composer_not_receptive` and keeps the attention for its delayed retry. Ordinary wakes stay fail-open on those captures. A Claude pane also counts as busy while its active-turn marker (`turn-activity/pane-<id>.json`, written by `UserPromptSubmit` and retired by the session-matched `Stop`, `StopFailure` and session hooks) is present, so a quiet tool phase is never woken. A marker whose turn ended without those hooks retiring it, such as an API-error end or a `Stop` hook cut short across a host sleep, stops counting only when that session's own Claude transcript ends with a turn-end record newer than the marker. Only known idle bookkeeping records may follow that turn end: a missing or unreadable transcript, a corrupt marker, a record it does not recognise, or any later prompt or turn activity keeps the pane busy, and age alone never retires a marker.

`wakeAcknowledgement` answers what the delivery counts cannot: whether a prompt recorded as `sent`
was ever consumed. One entry per woken binding, carrying `state` — `delivered` (inside the ack
window), `pending` (window expired, process alive, no agent action), `acknowledged` (an agent action
arrived after the wake), `unreachable` (no post-wake heartbeat; the binding is marked stale), or
`retry_cap_reached` (`CODORQ_SCHEDULER_WAKE_ACK_MAX_RETRIES` prompts expired unacknowledged and
automated redelivery is suspended) — plus `processAlive`, `unacknowledgedCount` and `retryCap`.
`processAlive` is reported separately from `state` on purpose: a live pane sitting on an unconsumed
prompt is the case that used to read as acknowledged. Only an identity-bearing agent action
(`workspace_my_work`, `task_update`, `task_activity_ping`) acknowledges a wake; a heartbeat does not.

Routine lead wakes additionally retain one durable slot per exact runtime session. A successful
`workspace_my_work` from the positively authenticated current recipient session acknowledges it.
Newer genuine bound work in that same current lead session supersedes an older reserved or pending
generation without acknowledging unread attention. Latest message/task/milestone references and
normal cooldowns survive; token rotation fences old senders. CLI queue reads, pane-title observations,
session replacement, unverified reads, heartbeats and timeout cannot create that work evidence.

Codex submission verifies the active composer even when unused viewport rows follow its footer.
Antigravity also requires a newly started turn or new prompt echo to verify submission. Runtime
delivery observes one delayed response, then permits at most one further named Enter only after
renewing the exact binding, current session, native client processes, executable work and holds.
The retry never pastes or clears input. Consumed input, old echoes, edited drafts, busy tools,
permission dialogs and changed or unreadable ownership cannot authorize another key.
After the initial Enter, an unacknowledged submission gets one bounded delayed check and at most
one further Enter, only while the complete runtime prompt is still in an idle composer and the
same pane root and Codex client processes remain present. Edited, clipped, busy, unreadable or
consumed input is never repasted or cleared by that retry. A matching echo from an earlier turn
does not prove a new submission. A wake pasted just as the client becomes busy retains its
binding/session/process ownership for Enter-only recovery when a later eligible scheduler attempt
finds it idle; a restart loses that process-local authority and leaves durable lead evidence.

Codex checkpoint nudges carry the exact lifecycle cycle and ask for the checkpoint only. The
runtime or operator owns the reset command. Checkpoint readiness, verified terminal submission,
agent acknowledgement and an observed reset are separate receipts.

`capacityRunway` is the last ready-runway evaluation for the workspace, the same object the
`capacity_runway` lead-channel delta and `leadView.capacityRunway` carry: per lane (`dev`,
`review`, `qa`) the executable ready count, idle and busy agent ids, the runway threshold
(`max(CODORQ_SCHEDULER_RUNWAY_MIN_READY_PER_LANE, idle agents + busy agents)`), `belowRunway`,
`uncoveredRole` (ready work, nobody live with the role) and `noCandidateTasks` (ready work whose
`requiredRoles` no live agent satisfies); plus `newlyIdleAgentIds`, `newlyUnavailableAgentIds`,
`nearReadyTasks` (every blocker already in flight or in a handoff stage), `promotableDrafts`
(complete spec, only the promotion is missing), `draftExceptions` (spec incomplete), and
`recommendations` classified as `add-agent`, `expand-role`, `repair-routing`, `promote-spec` or
`no-action`. `scope` is the active release (a summary task with an `active` delivery phase) when one
exists and falls back to the whole backlog only when the release itself holds nothing that could
restore its runway (`releaseRunwayNotRestorable`). The runtime never acts on a recommendation.

Context percentage policy does not block lead or general wake delivery, including at the advisory
soft threshold and `hardPct`. Context lifecycle may independently issue a compact directive, while
normal wake cooldown, genuine busy/compacting, operator-input, pause, and identity safeguards still
apply. Pending lead attention retries after transient delivery refusals when those guards clear.

`workConservation` is the work-conservation watchdog's verdict: executable unfinished work
(`ready` and the handoff statuses) that nobody is converting into progress. `stalled` is true when
a task has `no_eligible_actor` (no live, non-lead agent with the needed role) or
`dispatch_not_converted` (an idle eligible agent was dispatched to at the task's current stage
and has not claimed it within the grace window, 90s by default). `stalledTasks` and `taskIds` are
bounded (10), `totalStalledCount` is the real size, `pendingDispatch` lists tasks still inside
their window, and `lastGenuineProgressAt` dates the last claim or completion. Paused and draining
workspaces, dependency-blocked, waiting-for-human and lead-lane tasks, and ready work in a release
that is not open for execution are excluded; an agent still executing a task that a blocking
finding demoted underneath it counts as busy. The same reasons are merged into
`leadAction.reasons`, so one fingerprint and backoff governs the lead wake, and an unchanged cause
that survives three lead wake cycles is escalated to the operator once.

Important inputs:
- `workspaceId`

Use when:
- the lead wants to match idle agents to unblocked work

### `workspace_agent_prompt`

Codex `codorq-wake:` delivery checks a conservative composer budget before pasting when tmux reports pane dimensions. `prompt_exceeds_composer_budget` means no text or submit key was sent. Put the full instruction on `workspace/{workspaceId}/agent/{agentId}` and send a short `c`/read-channel prompt, or enlarge the pane and shorten the prompt. The budget reserves eight status/footer rows, allows at most six composer rows, and counts UTF-8 bytes at half the remaining width for wrapping slack; it is a conservative refusal threshold, not proof that the TUI will display every accepted prompt. If geometry cannot be read, existing exact insertion verification still applies and may refuse after paste. Existing clipped input is never submitted by suffix or transcript matching; inspect it before any retry.

Prompt delivery distinguishes accepted paste from confirmed submission. `prompt_insertion_unverified` means tmux accepted the paste but no Enter was sent because insertion could not be verified. `prompt_unsubmitted` means text remained after submit attempts; `prompt_consumed_without_submitted_turn` means submit keys were sent but a new turn was not confirmed. `prompt_ownership_unverified` refuses Enter-only recovery when the existing text is no longer exactly the runtime prompt. `prompt_ownership_changed` reports operator input detected after an initial submit attempt and stops further keys. `delivery_write_failed` and `delivery_verification_failed` identify command failures without claiming earlier steps had no effect. Inspect the pane before retrying any uncertain delivery; do not append another copy. The operator UI's guarded `enter:true` route reports the same reasons. Only confirmed delivery enters the `sent` list.

An uncertain lifecycle outcome persists on its cycle and suppresses another paste across scheduler ticks and runtime restarts. It does not count as a checkpoint or authorize compact/clear. Busy/input refusals that precede delivery remain retryable.

Send an opt-in check-in prompt (like `c`) to live, terminal-backed agent sessions.

When `dryRun: true` is set, the response echoes `dryRun: true` and reports reachable agents in a `simulated` array instead of `sent`. No delivery is attempted and no telemetry is recorded. This makes dry-run results unambiguously distinguishable from real deliveries.

The caller must already be bound to an agent identity through its MCP session. If `actorAgentId`
is supplied, it must match that bound identity. A bound agent may prompt only itself unless it is
the locked workspace lead; internal scheduler/system calls and the operator web route are the only
cross-agent exceptions. Every real refusal is written to scheduler wake history. Prompt text is
limited to `CODORQ_PANE_PROMPT_MAX_BYTES` bytes (default 4096) and rejects control characters other
than newline and tab.

Important inputs:
- `workspaceId`
- `agentIds[]`
- optional `actorAgentId` (must match the MCP session occupant), `prompt`, `dryRun`

Use when:
- the lead wants to wake specific agents, or an agent wants to wake itself, to re-check its queue

### `workspace_lead_transitions`

List recent lead-role transitions for one workspace.

Important inputs:
- `workspaceId`
- optional `limit`

Use when:
- auditing how and when lead ownership changed

### `approval_create`

Create a typed approval request for the operator. Typed approvals are the authorized path for protected actions; free-form chat approval is not.

Important inputs:
- `workspaceId`, `sessionId`, `agentId`
- `requestType`
- `description`
- optional `metadata`, `expiresAt`

The result carries `operatorLinks`, which the agent hands to the operator instead of a bare short id:
- `url`: the exact approval in the Cockpit, `/app?namespace=<ns>&workspaceId=<ws>&approvalId=<id>#home/needs-you`. The Cockpit opens the named namespace even when its own default is another one. It is absolute when the runtime knows the Cockpit address (`npm run up` records it as `CODORQ_WEB_BASE_URL`), and a path otherwise. Opening it focuses that approval under **Linked approval**, whether it is still pending or already decided, and says so when it belongs to another workspace. The linked approval does not wait for the workspace task graph or the release scope, so a slow or failed graph load cannot hide it.
- `approveCommand` / `denyCommand`: the serving runtime's own `node <runtime root>/dist/index.js approval-approve|approval-deny <id> --workspace <ws> --runtime <Cockpit address> --namespace <ns>`. They start with `! ` when the requester's client runs a `!` line as a local shell command (Claude Code, Codex, OpenCode); Antigravity gets the plain command to run in a terminal.
- `commandsUnavailableReason`: set instead of the commands when the runtime runs from source with no built CLI, when it does not know its Cockpit address (a command not bound to it could decide in another store), or for an identity takeover, which is decided in the Cockpit only.
- `note`: a reminder that a Codorq workflow approval is not a native command permission.

Use when:
- an agent needs typed operator authorization for a protected action

#### Operator CLI: `approval-approve` / `approval-deny`

`node <runtime root>/dist/index.js approval-approve <approval> --workspace <ws> --runtime <Cockpit address> [--namespace <ns>] [--decided-by <name>]` (and `approval-deny`) is the operator's shell alternative to the Cockpit buttons. It opens no store of its own: it posts to `POST /api/approvals/operator-resolve` on the runtime named by `--runtime`, which looks the approval up and decides it in that runtime's backend and namespace, whatever `CODORQ_DIR`, database or namespace the operator's shell would select. An unreachable runtime decides nothing. `<approval>` is the full id or a unique prefix of at least 8 characters. The runtime refuses, deciding nothing, when the reference is too short, matches several approvals of the workspace (`ambiguous`, listing them), belongs to another workspace (`wrong_workspace`), matches nothing (`not_found`), is already decided, or is an identity takeover. A decision is recorded with `decidedByKind: operator_cli`, `decidedBy` (default `operator-cli`) and `metadata.resolvedFrom: operator_cli` plus the OS user. Like the Cockpit, it is an operator convention rather than an authorization boundary: an agent able to run shell commands could run it too, so agents must never run it themselves.

### `approval_list_pending`

List pending approval requests for a workspace.

Important inputs:
- `workspaceId`
- optional `agentId`

Use when:
- the operator or lead wants to see which approvals are awaiting a decision

### `approval_resolve`

Resolve a pending approval request as `approved` or `denied`.

Important inputs:
- `id`
- `status` (`approved` | `denied`)
- `decidedBy`
- optional `actorAgentId` (must match the agent bound to the calling MCP session)
- optional `metadata`

Authorization: the resolving agent is the one bound to the MCP session, not whatever the arguments claim. That binding must still name the calling transport, so a transport whose identity was taken over by `identity_adopt` cannot decide, even when its id equals the runtime session id. The agent must be active or idle and belong to a workspace. The call is refused when the session is not bound to a live agent, when that agent is the approval's requester (no self-approval), when the approval belongs to another workspace, or when `decidedBy` claims a human (`human`, `operator`, `operator-*`); human decisions are recorded only through the Cockpit approve/deny routes and the operator CLI. The stored record carries `decidedByKind` (`operator_ui`, `operator_cli`, `agent`, or `system`) and, for agent decisions, `decidedByAgentId`.

A decision is recorded once: only a still-pending approval can be resolved, so a repeated or concurrent request is refused with `already approved`/`already denied` and changes nothing. After the decision is stored, Codorq posts it to the requesting agent's own topic (`workspace/<workspaceId>/agent/<agentId>`, read through `workspace_my_work.channelAttention`) and immediately wakes that agent with `codorq-wake: approval <id> <approved|denied> [for task <taskId>] — decision recorded, action not executed`. The wake uses the guarded prompt path, so workspace pause, busy or drafted composers, identity and pane checks still apply, but routine lead/worker wake switches and cadence do not suppress it. A refused wake stays pending on the approval (`metadata.agentWake`: `pending` → `delivered` or `failed`, with `attempts` and `lastReason`) and the scheduler retries it every 30 seconds for up to 30 minutes; a wake that never lands is marked `failed` and shown in the operator feed. Wake delivery never changes the recorded decision, and an approval means permission, not that the action was carried out: the agent reads the decision and then acts.

Use when:
- another agent (for example the lead) records a decision on a pending approval; operators decide in the Cockpit

### `agent_family_policy_get`

Read durable agent-family availability policies without exposing secrets.

Important inputs:
- optional `workspaceId`

Output:
- `global`: configured global policy per execution family (`codex`, `claude`, `antigravity`, `opencode`)
- optional `workspace`: configured overrides (`inherit` | `enabled` | `disabled`)
- optional `effective`: computed availability and source (`global` or `workspace`)

Use when:
- inspecting whether an agent family is globally or per-workspace enabled for autonomous assignment and wake

### `agent_family_policy_set`

Configure durable global or per-workspace agent-family availability policy.

Important inputs:
- `scope`: `'global'` | `'workspace'`
- `family`: `'codex'` | `'claude'` | `'antigravity'` | `'opencode'`
- `enabled`: boolean (required when scope is `'global'`)
- `mode`: `'inherit'` | `'enabled'` | `'disabled'` (required when scope is `'workspace'`)
- `workspaceId`: string (required when scope is `'workspace'`)
- optional `reason`, `updatedBy`, `operatorOverride`, `actorAgentId`

Authorization:
- Global scope mutations require operator or admin authority (via verified operator header in HTTP, CLI command, or admin role). Autonomous workspace lead agents cannot alter or lift the global safety ceiling.
- Workspace scope mutations require operator authority or an authenticated workspace lead agent (`lead` role).
- Autonomous non-lead worker callers and unauthenticated callers are rejected.

Precedence & Safety:
- Global `disabled` acts as a hard ceiling; a workspace `enabled` override cannot bypass a global disable without explicit global operator mutation.
- Policy changes do not abort active turns or steal in-progress work; agents finish their active turn, while subsequent autonomous assignment, dispatch, and wake are suppressed with diagnostic reason `agent_family_disabled`.

## 2. Task Tools


### Release planning tools

Optional workspace-scoped releases above the summary/task graph (contract `docs/plans/RELEASE_PLANNING_V1.md`). Backlog is the absence of a release; rank is ordering, not a dependency; membership never changes task status, claims or dependencies.

Release dispatch policy is explained once, in
[Release Planning: Operator Guide](RELEASE_PLANNING_OPERATOR_GUIDE.md#execution-policy-what-actually-gates-dispatch).
The parameters below set it; the guide says what the combinations mean. Note that
`executionMode` and not the lifecycle `state` is what gates dispatch.

- `release_create`: `workspaceId`, `name`, optional `version`, `startDate`, `targetDate` (YYYY-MM-DD, informational), `predecessorReleaseId` (same workspace, cycles rejected), `rank` (explicit rank shifts later releases down), `executionMode` (`planning_only` | `selective` | `open`, defaults to `planning_only`). New releases start `planned`, and therefore dispatch nothing until their mode changes.
- `release_update`: `releaseId`, `expectedRevision` (stale revisions are rejected with `RELEASE_REVISION_CONFLICT`), field edits, `executionMode`, and `state` transitions `planned -> active | cancelled`, `active -> released | planned | cancelled`. A `state` transition that does not name an `executionMode` writes the implied one as an explicit audited change: `active` implies `open`, and `planned`, `released` and `cancelled` imply `planning_only`. Activating while another release is active needs `allowParallel: true` — that constrains the lifecycle state only, not concurrent execution, which is governed by `executionMode`. Leaving `active`, or narrowing the execution mode (`open -> selective`, `open -> planning_only`, `selective -> planning_only`), clears scheduler-written assignments on the release's unclaimed `ready` tasks and records `release_gate_unassigned` events; lead assignments are kept and surface in `releaseHeld`.
- `release_reorder`: `workspaceId`, `orderedReleaseIds` (every release exactly once), `expectedRevisions`. Rewrites ranks 1..n in one transaction.
- `release_list`: releases ordered by rank with leaf-based `progress` plus `backlog` progress. `release_get`: one release with progress and member roots.
- `task_update` / `task_create` also accept `releaseExecution` (`inherit` | `allow_early` | `hold`, default `inherit`): the per-task opt-in to its release's policy. `allow_early` crosses a `selective` release gate and nothing else — it never bypasses dependencies, status, role matching, separation of duties, workspace pause/drain or claim safety. `hold` keeps the task out of dispatch even in an `open` release, and also when the task belongs to no release. It covers every waiting stage: `ready`, dev rework (`changes_required`, `qa_failed`), `ready_for_review`, `ready_for_qa` and `tested`. A held task is not dispatched, not woken for its assignee and not listed in `readyForMyRoles`, and the scheduler records `release_task_held`. Automatic finding assignment, assigned-not-claimed deadlines/retries, directed redelivery and pending Enter-only recovery check the current policy before acting. Guarded scheduler writes enforce that check atomically; a held waiting task keeps its current assignment and historical evidence. Task-specific delivery is rechecked after asynchronous pane and queue reads, so other runnable work cannot authorize a held task prompt. Work already claimed (`in_progress`, `review_in_progress`, `qa_in_progress`) is not pulled back. The release execution mode still gates only the first `ready` claim; review and QA stages ignore it.
- `task_release_move`: `workspaceId`, `targetReleaseId` (or `null` for Backlog), `items[{taskId, expectedUpdatedAt}]`, optional `acknowledgeActiveWork`. Moving a task out of Backlog subjects it to the target release's policy, so a move into a newly created release parks it until that release's mode changes. Items must be membership roots (a standalone task or the top summary); a descendant is rejected with `CHILD_RELEASE_DIVERGENCE` naming the root. The whole subtree moves in one transaction; any stale item rejects the batch (`RELEASE_MEMBERSHIP_CONFLICT`); `released` releases are locked in both directions (`RELEASE_SCOPE_LOCKED`); tasks whose root cannot be resolved (cycle or depth cap) reject with `ROOT_UNRESOLVABLE`; running work requires `acknowledgeActiveWork: true` and keeps its claim.

Reads: `task_get` and `task_graph` expose `releaseId` per task, `task_graph` adds `releaseState` per node and `releases[]` for the workspace. Creating a task under a summary (`summaryTaskId`, `parentSummaryTaskId` or `parentTaskId`) inherits the root's release; `task_create` accepts `releaseId` for roots only.

### `task_list_upsert`

Create or update a task list.

For workspace-driven work, the list often resolves to a workspace-scoped list such as:
- `<namespace>::workspace-<workspaceId>`

### `task_create`

Create a task.

For an executable child, include `metadata.parentTaskId` and `metadata.summaryTaskId` in the
initial call; do not create a standalone task and assume reparenting removes its own workflow.
Summary containers belong to lead coordination and must not be dispatched as worker tasks.
Keep summary flags and an own workflow off ordinary leaves. Inspect the returned hierarchy
and workflow before assignment; preserve task history if correction is refused. See
[Summary containers and executable children](../agents/MULTI_AGENT_PLAN_EXECUTION.md#summary-containers-and-executable-children).

Recommended metadata for Codorq v2 work:
- `workspaceId`
- `kind`
- `requiredRoles`
- `assignedAgentId`
- `acceptanceCriteria`
- `testPlan`
- `delivery`: Object containing `phases`, `operatorNotes`, and `strategicContext` for summary tasks. Leads receive a computed `healthSnapshot` automatically when `delivery` is present.

Integration tasks must also set `sourceTaskIds` to the non-empty, unique ids of every task whose changes they integrate. Each source must exist in the same workspace task list; missing, duplicate, cross-list, and self references are rejected. Codorq derives `sourceSodActors` from those tasks and their durable events. Callers should not write that derived field directly. Review and QA dispatch and direct claims exclude every source implementer and reviewer as well as the integration task's own actors. A source task's QA agents are deliberately not excluded: they authored nothing, so they remain eligible to review or QA the integration. At most 32 source ids are accepted. When no independent reviewer or QA agent exists, an active lead can authorize an audited fallback for this source-provenance exclusion only: `task_update` with `metadata.routing.sodSourceFallback = { authorize: true, reason, allowSourceImplementers?, allowedAgentIds? }` (`null` revokes; it is refused at `task_create` and for anyone but an active lead). By default the fallback admits only source reviewers and QA participants; a source implementer needs `allowSourceImplementers: true`, and a non-empty `allowedAgentIds` list restricts it to those agents. Authorizations recorded without these fields get the default scope. The scope is enforced from the stored authorization, not the reason text, at selection, claim, QA result and `tested`. The scheduler still prefers any independent agent, selects from agents excluded solely by source provenance, records the selection and candidate assessment on the task, and notifies the lead; the current implementer and reviewer remain excluded. See the integration-task section of the agent guidelines. Tasks created before this field existed remain ordinary legacy tasks with no inherited exclusions. If such a task's `sourceTaskIds` was archived into history because the runtime did not yet accept it, write the field again with `task_update` to derive the exclusions onto the task row.

### `task_transition`

Source reference for the opt-in ordinary-task adapter. Verify profile availability on the installation you operate. Default `legacy-full` neither
lists nor serves it. Input is closed: `{ taskId, expectedVersion, action }`. `expectedVersion` is
the task's already observed `updatedAt`, available from normal queue/detail results; no extra
discovery call is required. Actor and workspace come from the current verified MCP transport.

| Action | Legacy transition | Meaning |
| --- | --- | --- |
| `claim_implementation` | `ready` / `changes_required` / `qa_failed` → `in_progress` | Own implementation/rework claim |
| `handoff_review` | `in_progress` → `ready_for_review` | Handoff, not reviewer claim |
| `claim_review` | `ready_for_review` → `review_in_progress` | Independent reviewer claim |
| `approve_review` | `review_in_progress` → `ready_for_qa` | Freeze candidate through existing guards |
| `claim_qa` | `ready_for_qa` → `qa_in_progress` | Independent QA claim |
| `pass_qa` | `qa_in_progress` → `done`, explicit non-Git policy only | Existing durable QA/result checks still required |

Write candidate/handoff metadata through `task_update`, findings through their named tools and QA
results through `qa_result_add`; this adapter fabricates none of them. `request_changes` and
`fail_qa` currently return `outcome_mapping_unavailable` because atomic outcome-reference binding
is not implemented. Git `pass_qa` returns `delivery_link_mapping_unavailable`; use the existing
QA-result plus guarded `task_update` → `tested` path. This slice does not close Git work as `done`,
create a linked delivery task, migrate phase/claim storage, or replace the separate summary,
parking, recovery, cancellation or same-candidate QA-addendum paths.

All writes retain central actor, role, SoD, dependency, hold, candidate and delivery guards. The
internal optional expected-version condition checks the initial row and atomic mutation;
PostgreSQL additionally retains its existing `xmin` CAS. SQLite versioned writes use an IMMEDIATE
transaction spanning their initial synchronous read, guards, row and audit writes. Public legacy
`task_update` arguments and omitted-condition behavior are unchanged.

The version is timestamp equality, not a monotonic revision: same-millisecond or out-of-band
writes preserving `updatedAt` before the central read can remain indistinguishable. PostgreSQL
`xmin` protects changes after its own read even if timestamps are reused. Do not treat this
adapter as a strong revision-token or completed five-phase migration. A detected mismatch returns
`TASK_UPDATE_CONFLICT` without automatic retry. Receipts return the resulting `expectedVersion`
and distinguish a claim action from a handoff; the phase is a projection, not a new stored claim.

### `task_release_held_qa_claim`

For an incomplete `qa_in_progress` task already under a task-level `hold`, its transport-bound QA owner can use `task_release_held_qa_claim` with `taskId`, `workspaceId`, the current `expectedVersion` (`task.updatedAt`), and a non-empty `reason`. This moves the task back to `ready_for_qa` without recording a QA verdict, removes its current QA assignment, and preserves the hold, prior results and evidence. The tool refuses a different or unbound actor, a stale version, a task without the hold, or a different workspace. A lead must separately decide when to lift the hold; this operation does not authorize a retry or dispatch.

### `task_recover_source_worktree`

For a `tested` Git task whose top-level `metadata.worktreePath` is missing (for example on an older task promoted before strict binding enforcement), the current transport-bound active workspace lead can use `task_recover_source_worktree` with `taskId`, `workspaceId`, `expectedVersion` (`task.updatedAt`), and a non-empty `reason`. Caller-supplied paths, owners, or `actorAgentId` values grant no authority; the server verifies the workspace's active lead from the MCP transport session, loads `acceptedCandidate`, a matching `PASS` QA result, the recorded implementation owner, and pre-existing `evidence.worktreePath`, and validates a real non-symlink agent-owned directory whose `--git-common-dir`, `HEAD`, and `refs/heads/<branch>` match the workspace and accepted candidate. When valid, it atomically restores `metadata.worktreePath`, records `metadata.sourceWorktreeRecovery` with `originalWorktreePath: null` and `originalWorktreePathAbsent: true`, emits a `source_worktree_recovered` task event, and preserves `acceptedCandidate`, `reviewedCandidate`, `evidence`, `integrationLane`, `deliveryReceipt`, and `status: "tested"`. Ordinary `task_update` cannot add or change `metadata.worktreePath` on `tested` Git tasks or write `metadata.sourceWorktreeRecovery`.

The same tool rebinds a recorded `metadata.worktreePath` once, when the QA-accepted candidate was committed in a different worktree than the recorded binding. This is typical when a second agent fixes a review or QA finding in its own worktree. The server takes the accepted commit, branch and owner from the task, not from the caller. It validates `evidence.worktreePath` with the same layout, Git-registration, `HEAD` and branch checks. It refuses with `SOURCE_WORKTREE_RECOVERY_SOURCE_NOT_MOVED` while the recorded worktree still checks out the accepted commit on the accepted branch. It refuses with `SOURCE_WORKTREE_RECOVERY_ALREADY_BOUND` when both paths name the same directory. On success it records `sourceWorktreeRecovery` with `state: "rebound"`, the previous `originalWorktreePath`, the reason and the acting lead, and emits a `source_worktree_rebound` event. Retained cleanup then validates against the rebound path.

When rebinding a stale recorded `metadata.worktreePath` to a standalone clone (whose `--git-common-dir` is its own `.git` rather than the workspace repository), the verified current workspace lead may pass `allowStandaloneClone: true`. Missing-path recovery still refuses standalone clones. With `allowStandaloneClone: true` on a rebind, the server additionally verifies standalone `.git` registration (non-symlink), shared commit-root/shallow-boundary identity in the workspace repository, full commit and tree match (including `evidence.tree` when recorded), and records `standaloneClone: true` and `observedTree` in `sourceWorktreeRecovery` and audit events.

### `task_update`

Update title, status, priority, complexity, ownership, tags, or metadata.

Lowering `complexity` on P0 or `security` tasks, or removing their last P0/security marker, requires a verified workspace lead/operator MCP session or the local operator UI. Claimed `actorAgentId`, `agent: "human"`, pins and unverified CLI writes grant no authority. Ordinary edits remain available; authorized reductions are recorded in task events.

Use it for:
- honest status transitions
- ownership changes
- refreshing acceptance criteria or test plan
- moving work through review and QA gates

Important inputs:
- optional `detail`: `compact` (default) returns a mutation receipt; `full` returns the whole updated task record.
- optional `assignedAgentId`: explicit assignment as a first-class field; `null` clears the current assignee. It is applied through the same assignment canonicalization as `metadata.assignedAgentId`, and the receipt lists `metadata.assignedAgentId` as changed. A write that names an assignee the task does not end up with is warned about in the receipt rather than answered with a bare ok.
- optional `external_key`: stable external tracker key (for example the Jira bridge join key). It is part of the task metadata contract, so it stays on the task row across later metadata-only updates.
- a metadata-only call (no `status`) never changes lifecycle status or assignment. Metadata keys outside the bounded contract are archived to task history instead of the row; the receipt warns `Requested metadata.<key> was NOT applied ...` for each one, and `task_get includeHistory:true` returns the archived values.

**Response shape:** `task_update` returns a compact mutation receipt by default — task id, title, resulting status (with `previousStatus` when it changed), assignment, `updatedAt`, the names of the fields that actually changed, any warnings, and a `refs` pointer for full retrieval. It does not echo unchanged description, acceptance criteria, test plan, or accumulated metadata history; a task carrying narrative metadata used to cost roughly 10k input tokens per transition. Read detail with `task_get` (prefer `detail: "compact"` for routine reads) and pass `detail: "full"` here only when a caller genuinely needs the whole record back in the write response. Durable task fidelity is unchanged — only the response is trimmed.

**Status is explicit only:** a `task_update` that does not pass `status` preserves the task's current status exactly. A metadata-only write never moves a task between workflow stages and is never recorded as the author of a transition, even when the task still carries stage markers (`requiredRoles`, `lastReviewerAgentId`, `lastQaAgentId`) left over from an earlier review or QA cycle. Every real status change is validated against the normal transition table. Leftover markers on a task parked in `ready` or `blocked` are reported by `workspace_consistency_check` as a `task_stage_marker_drift` advisory naming the lane they suggest; acting on it is an explicit decision for the lead or the authorized stale-blocked recovery sweep, not a side effect of an unrelated write.

**Unknown arguments are rejected:** `task_create` and `task_update` refuse any top-level argument they do not declare, before any mutation runs, so nothing from that request is applied. The error names the unsupported keys only, never their values, and points at the parameter that carries the intent: `metadata.requiredRoles` for `role`, `metadata.handoff` for `handoff`, `actorAgentId` for `agentId`. It also lists the supported arguments, which is what turns a typo into a two-second fix. Previously an undeclared argument was silently stripped and the call returned success, so a task created with `role` reached no role lane and nobody saw it. Anything the tool does not declare belongs in `metadata`.

**Correction ownership:** an explicit `assignmentRecovery` replacement is checked against workspace, active status, pause, required roles, capability floor and current dispatchability before the async operation returns success. Open-finding reconciliation preserves an eligible current correction owner and selects a fallback when that owner becomes ineligible. Source implementer and reviewer attribution remain intact; wake and claim checks still require current eligibility.

**Concurrent PostgreSQL updates:** every ordinary `task_update` compares the database row version from its initial read, including scalar and metadata-only edits. If another writer changes or deletes that row, the losing call returns an MCP error with `{ "ok": false, "error": { "code": "TASK_UPDATE_CONFLICT", "taskId": "...", "message": "..." } }`, not a success receipt. That call applied no task edit or mutation event. Read `task_get`, reconcile the current state with your intended patch, and resubmit only if still appropriate; the server does not retry stale intent automatically. Active-claim and transition checks still apply. SQLite keeps its existing synchronous mutation path.

For PostgreSQL ordinary updates, list repair, the task row, `task_updated`, and archived metadata-history events commit together on one connection; an event-insert failure rolls them back. Derived summary-workflow synchronization, file mirrors, liveness touches, and notifications are not part of that transaction. A later side-effect error can therefore occur after durable task acceptance. A connection loss during `COMMIT` also has an uncertain outcome: read the task and its history before deciding whether to resubmit, rather than treating every error as proof that nothing committed. This contract does not change the separate `assignmentRecovery` operation or other mutation APIs.

Delivery metadata rules (`metadata.delivery`):
- `phases[]` merge by `id`; invalid `status` values normalise to `pending` (valid: `pending`, `active`, `released`, `done`)
- `operatorNotes[]` are append-only — new notes are added after existing ones, never replacing them
- `healthSnapshot` is rejected as a write input; it is computed on read by `task_get` (children counts, `momentum`, `criticalPath`, `parallelizableNow`)
- `summary_task_brief_get` returns the task's `delivery` block alongside the living brief
- leads see all active deliveries in `workspace_my_work` → `leadView.activeDeliveries[]` (priority-sorted, active phase first, stalled flagged, with per-role idle/active agent availability)

### `task_dep_add`

Add a dependency between two tasks.

Use when:
- one task should not start before another is complete
- you need explicit blocker modeling

`depType` is `blocks` (default) or `source_integrated`:
- `blocks` keeps the dependent blocked until the dependency is `done` or `cancelled`. Use it for
  delivery, deployment and anything that needs the dependency's delivery receipt.
- `source_integrated` also opens on a `tested` dependency once the lead has recorded, and the
  runtime has verified, that its QA-accepted candidate is integrated into the approved target
  ref. Use it when the dependent only needs the dependency's source on main.

The lead records the integration on the tested dependency with
`task_update(metadata: { sourceIntegration: { targetRef, targetCommit, method } })`, where
`method` is `ancestor` (the accepted commit is contained in `targetCommit`) or
`mapped_cherry_pick` (with `mapping: { candidateCommit, integrationCommit }`). The runtime refuses
it from anyone but the lead, on any status other than `tested`, for a ref other than the delivery
policy's target, or when `targetCommit` is not on that ref or does not contain the integrated
commit. It stores only what it verified, stamped with the accepted candidate, the QA result, the
lead and the time; blocked `source_integrated` dependents are promoted at once. When the runtime has
no workspace repository, or the integration was done by an external system, the lead adds
`verification: { mode: "reported", reportedBy, reportedAt, refs }` instead: the runtime runs no Git,
requires full commit object IDs, at least one PR, merge or pipeline reference in `refs`, and a
`reportedBy` other than the task's implementer or the rework implementer whose commit-bound finding
verification produced the accepted candidate, and stores the report with the runtime-stamped
`recordedBy`/`recordedAt`. Task detail labels it reported, not repository-verified. Reopening the
dependency (`tested -> in_progress`) drops the record and closes those edges again. A
`ready -> in_progress` claim re-checks every dependency at write time and is refused while any is
unsatisfied, so a dependent promoted before an edge closed again cannot still be claimed. Every reader
of dependency state (graph, task detail, ready queue, wake keys, promotion and recovery sweeps)
applies the same rule.

### `task_dep_remove`

Remove a dependency between two tasks.

Important inputs:
- `taskId`
- `dependsOnTaskId`

Use when:
- a previously modeled blocker no longer applies

### `task_ready`

List unblocked ready tasks in a list.

Use when:
- an implementer wants to discover actionable work
- the lead wants to inspect what is currently dispatchable

### `task_graph`

**Class:** SUMMARY by default, HEAVY for detail modes. Returns a bounded lead-facing portfolio summary by default. Use `mode: "lite"` or `mode: "full"` only when graph detail is explicitly needed.

Return the task graph and recent task events for one list.

Important inputs:
- `mode`: `"summary" | "lite" | "full"` (default `"summary"`). Summary returns portfolio rollups, active sprint rows, parked backlog counts/samples, archive counts, bottlenecks, stale assignments, and next actions. Lite returns trimmed graph detail, and full returns the complete graph.
- `eventsLimit`: number (default 100 for `lite` and `full` modes).

Use when:
- you are acting as lead and need a bounded portfolio/active-sprint overview before drilling into details
- you need the full dependency structure for planning
- you need the complete event history for one list

**Operating model:** default summary mode separates active sprint/current summary tasks from parked backlog and archive. Park stale drafts or intentionally deferred tasks with backlog/portfolio metadata; they stay out of active sprint rows but remain visible in parked backlog counts/samples and in explicit `lite`/`full` detail modes.

**Routine Safety:** Routine agents should NOT call `task_graph` for check-ins. Use `task_ready` or `workspace_my_work` for actionable work discovery. If the complete graph is too large, the tool returns a `file-ref` envelope (progressive disclosure).

### `task_get`

Get details for one task by id.

Important inputs:
- `taskId`
- optional `detail`: `compact` (default) returns the semantic fields (title, status, acceptance criteria, test plan, assignment, hierarchy, blocked reason) and drops runtime scheduler bookkeeping; `full` explicitly returns the raw record including dispatch/routing/review metadata.
- optional `includeHistory`: also return `metadataHistory` — the archived out-of-contract metadata fields (superseded routing, handoff, verification, and correction evidence), newest first. Use `historyLimit` to change the page size (default 20, max 200).

The task record itself carries only bounded current state (see AGENT_GUIDELINES § "Bounded Task Metadata Contract"). Anything a write superseded lives in `task_metadata_history` / `task_metadata_archived` events, which is what `includeHistory` reads.

Use when:
- you already know a task id and want its detail without listing a queue
- you need the audit trail of how a task's routing, handoff, or verification state got where it is

### `task_list_by_status`

List tasks by status in a workspace. Returns a compact summary (id, title, status, priority, complexity, updatedAt, assignedAgentId); use `task_get` for full detail.

Important inputs:
- `workspaceId`
- `status`
- optional `limit` (default 50, max 200)
- optional `assignedAgentId`

Use when:
- you need every task in a given status, e.g. all `ready_for_review` or all `blocked` work

### `task_activity_ping`

Emit a lightweight, task-linked activity heartbeat so `stale_in_progress` alerts do not fire while an agent is genuinely working.

The MCP transport must already be bound to the same actor and workspace; subject IDs cannot bind it. Successful active-work heartbeats may include up to three instruction-topic references from the existing 20-row per-topic, 24-hour history window, ordered by channel audience priority. No message bodies are included. `channelAttentionUnavailable: true` means the optional history read failed after the heartbeat was recorded; do not retry the write to read attention. Use `channel_read` instead. A missing hint is not proof that no instruction exists. No new timer, channel connection, enable switch or terminal injection is added; existing history remains readable without a running socket.

Important inputs:
- `workspaceId`
- `taskId`
- `actorAgentId`
- optional `phase`, `note`, `terminalSessionId`

Use when:
- you have been working an active task for more than ~60-90s without another MCP write; rate-limit to at most once every 2-3 minutes per task

## 3. Review Tools

### `review_finding_create`

Create a structured review finding.

Recommended fields:
- `workspaceId`
- `taskId`
- `authorAgentId`
- `severity`
- `category`
- `title`
- `detail`
- optional `filePath`, `line`, `proposedFix`
- optional `blocking`

`blocking` is the author's explicit statement of whether the finding must be fixed
before the task may advance. Set `blocking: false` when recording an accepted
follow-up, residual risk, or informational note, so that filing it does not
override an ACCEPT verdict and reroute the task to `changes_required`.

Omit it only when you genuinely have no opinion. An omitted flag falls back to a
narrow heuristic that treats a finding as non-blocking only when it is severity
`low`, category `risk` or `test_gap`, *and* its prose matches a phrase like
"non-blocking" or "residual risk" — so an honest medium/design follow-up, however
it is worded, will block unless you set the flag.

### `review_finding_update`

Update a finding.

Pass `actorAgentId` when changing status so the durable task-review timeline can attribute the resolution. Older callers may omit it; Codorq then records the transition without inventing an actor.

Typical use:
- mark as `accepted`
- mark as `rejected`
- mark as `fixed`
- refine the finding text

Changing `status`, `blocking`, `severity` or `category` is a review decision. The task's own implementer cannot make it on a finding someone else filed, rotated or not; it adds fix evidence to the text instead, and the reviewer or the lead decides. A finding the implementer filed on its own task stays its own to settle.

### `review_finding_list`

List findings for a workspace, optionally filtered by task or status.

Use when:
- the lead wants the review backlog
- a reviewer wants to inspect open findings
- a developer wants to see what needs fixing

### `pr_review_start`

Start a first-class PR review workflow. Parses the PR URL, creates one summary task with PR metadata, and spawns scoped reviewer child tasks (default split: correctness/runtime and integration/maintainability).

Required inputs:
- `workspaceId`
- `prUrl` — GitHub or Bitbucket PR URL (provider/org/repo/number are parsed automatically)
- `actorAgentId`

Optional inputs:
- `reviewerCount` — 1..5, default `2` (1 collapses the split into a single review task)
- `baseBranch`, `headBranch` — override anything parsed from the URL
- `commitRange` — e.g. `base..head`
- `mergeBase` — merge-base commit SHA between base and head
- `relatedTickets[]` — Jira/Linear/GitHub issue references

Output:
- `summaryTask` — the PR review summary task (`kind: 'pr_review'`, `workflow: 'review'`, `phase: 'review'`, `requiredRoles: ['reviewer']`, `status: 'ready'`); PR metadata is persisted under `prUrl`, `prProvider`, `prOrg`, `prRepo`, `prNumber`, `prBaseBranch`, `prHeadBranch`, `prCommitRange`, `prMergeBase`, `prRelatedTickets`.
- `reviewTasks[]` — one to three scoped reviewer child tasks (`[Review A]` correctness/runtime, `[Review B]` integration/maintainability, `[Review C]` security/edge-case risk when `reviewerCount >= 3`) linked through `summaryTaskId`, each `status: 'ready'`, `requiredRoles: ['reviewer']`.

Workflow:
1. Call `pr_review_start` once per PR to seed the summary + reviewer child tasks.
2. Reviewer agents pick up the child tasks via `readyForMyRoles.reviewer` (no direct assignment needed).
3. Each reviewer records issues with `review_finding_create` against their child task.
4. The lead consolidates findings on the summary task and records the final approve/request-changes recommendation (blockers, non-blockers, test gaps, residual risk).

See `templates/skills/codorq-pr-review/SKILL.md` for the behavioral contract.

## 4. CLI Ingest Helpers

These are CLI commands, not MCP tools, but they are useful when you want to import older local agent sessions into Codorq.

- `npm run dev -- ingest-codex`
- `npm run dev -- ingest-claude`
- `npm run dev -- ingest-antigravity`

Use them when:
- you want older local transcripts in Codorq session search
- you need cross-family historical context after switching tools
- you want Antigravity session logs normalized into the same session/message model as Codex and Claude

## 5. QA Tools

### `qa_result_add`

Record a QA result.

Recommended fields:
- `workspaceId`
- `taskId`
- `agentId`
- `outcome`
- `executedChecks[]`
- optional `failingChecks[]`
- optional `notes`
- `candidateCommit` on Git tasks: the full commit object ID (40 or 64 hex) the checks actually executed

A Git task moves to `tested` only on a current-round PASS whose `candidateCommit` is the review-approved candidate. A PASS that names no commit, or another commit, stays on record but cannot accept the candidate: record a new PASS from QA on the approved candidate, or send a changed candidate back through `in_progress`, review and QA. The CLI takes `--candidate-commit`.

An `outcome: "pass"` from an agent below the task's complexity tier is refused with `capability_below_task_complexity` unless a `capabilityFloorOverride` names that agent. A `fail` is always recorded. On P0 or `security`-tagged tasks the override does not extend to the `done` transition, which needs a QA agent at the task tier.

### `qa_result_list`

List QA results for a workspace or task.

Use when:
- the lead needs recent validation state
- QA wants to review the execution history
- the human wants an auditable summary of checks

## 6. Memory Tools

Memory vNext direction:
- keep `scope` as the broad container
- add richer metadata over time:
  - `memoryType`
  - `topic`
  - `sourceRef`
  - `confidence`
- prefer short generated briefs over raw startup dumps

See [Memory vNext](../memory/MEMORY_VNEXT.md) for the design direction.
See [Memory Status](MEMORY_STATUS.md) for currently supported behavior and limitations.

### `search_memory`

Search durable memory and session content.

Use when:
- you suspect a decision or preference already exists
- you need collaboration history
- you need project-specific recall before asking again

Useful filters:
- `scope`
- `memoryType`
- `topic`
- `agent`
- `days`

### `save_memory`

Upsert a session and optionally append a message.

Use when:
- recording session context
- importing or mirroring session history

### `get_context`

Return recent messages for a session.

Use when:
- resuming a known session
- summarizing recent activity from one session id

### `save_lesson`

Store a reusable lesson.

Use when:
- a debugging insight or process lesson should be reusable later

Do not use for:
- one-off routing, callsign, pane, or batch-status decisions, such as assigning a QA batch to one named agent

Use `memory_post_status`, `channel_post`, `capture_checkpoint`, or task metadata for transient routing/status notes. A routing entry belongs in `save_lesson` only when it states a reusable principle or includes concrete source evidence.

### `forget`

Delete one saved session and its messages.

### `memory_get`

Read a markdown memory file or line range. `path` is relative to the data directory, for example `memory/preferences/<file>.md`, `MEMORY.md` or `daily.md`. Absolute paths and `#<block>` suffixes are refused. To find a keyed entry, use `search_memory` (see `memory_upsert`).

### `identity_adopt`

Bind this MCP transport explicitly to an existing pane identity. Fresh Claude startup normally
uses the atomic `workspace_my_work(..., identityProof)` path above; `identity_adopt` remains the
reconnect and hookless recovery tool.

Input: `workspaceId`, `agentId`, `proof`. The proof comes from the `Identity Proof:` line of the
hook output. The hook mints it through the `identity-proof-mint` CLI command, and the runtime
issues one only when the agent holds that hook session as its runtime session (live, lapsed, or
missing only its session row while the agent and stable same-pane binding still name that exact
session), the pane exists in live tmux, and the minting process
itself runs inside that pane (it descends from the pane's root process; otherwise the refusal is
`caller_not_in_pane`). The pane may equal the recorded binding, or it may be a new destination
when every recorded stable old pane is absent. Source and destination are verified against one
successful authority snapshot with strictly validated scalar fields, excluding arbitrary title,
path and command text. Tabs in those UI fields cannot shift the identity liveness decision;
malformed or duplicate authority rows fail closed. Command errors/timeouts are not evidence of absence. Mint returns
`previous_pane_unverifiable` on inspection failure, and adoption refuses without moving the
identity. Restore reliable inspection before minting a new single-use proof; this refusal never
permits replacement registration. Legacy coordinate-only bindings follow the same rule.
`previous_pane_still_live` protects a genuinely
live old binding; `current_pane_occupied` prevents a reused pane from displacing another live
agent. The checks run again under the pane-identity lock during adoption. The ids are public, so
they are never accepted as proof of origin on their own. Only a sha256 hash of the token is stored.

A proof is single-use and expires 15 minutes after minting. On success the transport is bound
exactly as `agent_register` would bind it. On failure the call returns `isError` with
`error` set to `identity_proof_invalid` (unknown proof, wrong agent or workspace, or the agent
no longer holds that session), `identity_proof_expired`, or `identity_proof_consumed`, and
nothing changes: no binding, no liveness touch, no agent or session write. Of two concurrent
calls with the same proof, exactly one succeeds.

Proof minting returns one recovery action. A missing runtime-session row does not erase a
surviving terminal binding: its stable pane id, or its legacy coordinates when no stable id
exists, must also be proven dead. Only when an expired identity has neither a recoverable session
nor surviving live binding evidence is the result `reason: "identity_continuity_unrecoverable"` with
`recovery.action: "register_replacement_identity"`, `registerExactlyOnce: true`, the old agent id,
and whether the same replacement must claim a missing lead role. This is the only proof refusal
that authorizes registration. Register once, then have the lead reassign the old identity's durable
assigned/in-progress tasks; never create separate worker and lead replacements. Every other reason
requires the named pane/operator correction and does not authorize a replacement.

The replacement comes from a fresh conversation in the pane, not from the conversation that ran
the old identity. A resumed conversation keeps its session id, and the expired identity still holds
that session id, so `agent_register` from it is refused with `agent_attach_refused` /
`identity_bound_to_another_transport`. Start a new conversation in the same pane (for example
`/clear` in Claude Code, or a new Codex thread). Its SessionStart hook registers exactly one
replacement identity for the new session and pane and prints the Bound Identity block. The agent
binds to it with that `identityProof` on `workspace_my_work` (or `identity_adopt`) and never calls
`agent_register` manually: a second registration for the same session is refused the same way. The
lead then sets the replacement's roles and hands over the predecessor's checkpoint and tasks. The old
identity stays expired and is not reclaimed.

### Recovery CLI discovery and ancestry refusals

The project checkout and the serving Codorq installation can be different directories.
An old project-local `dist/index.js` can report an unknown `identity-proof-mint` command.
That is a CLI selection problem, not permission to register another identity. Resolve the
runtime root from the operator's deployment/launch record and the configured Codorq hook
or launcher script path (Claude settings hooks, Codex notify command, or the managed
launch configuration). Corroborate it with the serving runtime's launcher; a configured
path can itself be stale. An HTTP MCP URL identifies an endpoint, not its filesystem root.
If the root is ambiguous, ask the operator to identify it; do not search for a convenient
old build, assume cwd, or treat `CODORQ_RUNTIME_ROOT` as a universal discovery mechanism.

Set a task-specific shell variable to that verified absolute root, then check the built
CLI without opening a database or minting a proof:

```bash
codorq_recovery_root=/verified/absolute/runtime-root
node "$codorq_recovery_root/dist/index.js" identity-proof-mint --help
```

The help must expose `--workspace`, `--agent-id`, `--tmux-pane`, and `--session`.
If it does not, stop and report the selected path/version to the operator. Do not build,
restart, switch databases, or substitute another installation as a recovery workaround.
Use the installation's existing connection configuration for the same workspace runtime;
do not print credentials while checking it.

Run the mint in the actual agent pane using its process-owned live pane and the exact
runtime session recorded by the hook or authenticated runtime response:

```bash
node "$codorq_recovery_root/dist/index.js" identity-proof-mint \
  --workspace <workspace-id> --agent-id <existing-agent-id> \
  --tmux-pane "$TMUX_PANE" --session <exact-runtime-session-id>
```

`caller_not_in_pane` fails closed when the readable caller chain does not reach the
named pane root (including an invalid caller PID). `caller_ancestry_unverifiable`
distinguishes missing evidence: its bounded `diagnostic` identifies `tmux_pane_pid`
or `process_table`, with a read failure, timeout, invalid pane PID, empty table,
incomplete chain or cycle. Only allowlisted OS error codes and a numeric exit status
may be included; process commands and stderr are never returned. Neither refusal
grants a proof, changes an identity or authorizes replacement registration. Older
serving versions may collapse unreadable evidence into `caller_not_in_pane`.
Check read-only tmux pane PID evidence and whether `ps` can observe the caller's parent
chain. A permission-denied `ps` result is missing evidence, not proof of a mismatch or
permission to weaken the guard. If inspection was denied and this is the same own-pane
command, request the platform's narrowly scoped escalation for that exact mint command,
with the same verified root, workspace, existing agent, pane and runtime session. This
is an approval request, not automatic blanket unsafe execution. If approved, retry once
from the same own pane. If ancestry still mismatches or inspection remains unavailable,
stop and report sanitized evidence. When the tool shell actually runs outside tmux, the
operator must execute the command directly in the agent pane instead.

A launcher already using `--no-daemon` does not establish the tool caller's ancestry
or its recorded runtime session. Verify those separately. An unreadable ancestry
probe cannot prove a daemon or session mismatch caused an incident; live recovery
requires the affected agent's own successful mint, adoption and authenticated check-in.

Never spoof environment/PIDs, borrow another pane, inject shell commands with tmux
send-keys, relax identity guards, or register a duplicate to bypass this refusal.
A successful mint returns a single-use proof: pass it directly to `identity_adopt` on
your own MCP transport, then `workspace_my_work` with `cursor: "full"`. Follow the returned
checkpoint reference (the `agent-checkpoint-get --workspace <workspace-id> --agent-id
<existing-agent-id>` CLI pointer or returned continuation) and restore the durable task
state before resuming. Proofs must not be copied into tasks, channels, logs or memory.
A mint success alone does not bind the transport or prove checkpoint restoration.

### Refreshing installed recovery guidance

Template changes reach clients only after the updated installation's skills are synced.
From that verified updated root, run `npm run skills:drift-check` first. Reconcile unique
`install_ahead` content into shipped templates before syncing: sync overwrites installed
copies without a backup. Verify the CLI options with `skills-sync --help`, then preview:

```bash
node "$codorq_recovery_root/dist/index.js" skills-sync \
  --root "$codorq_recovery_root" --agents codex,claude,antigravity --dry-run
```

After reviewing the preview, the operator runs the same command without `--dry-run`
and repeats `npm run skills:drift-check` from that root. `--root` explicitly selects the
updated template source; launching an absolute CLI from an old cwd alone is insufficient.
The sync currently prefers a legacy `skills/` directory if one exists, otherwise
`templates/skills/`; inspect the selected source before approval. `agent-setup --agent
<family> --root <root>` also syncs skills but additionally changes hooks/MCP configuration;
use `skills-sync` for a guidance-only refresh. User roots are `~/.codex/skills`,
`~/.claude/skills` and `~/.gemini/antigravity/skills`. OpenCode has no skills-sync target;
its canonical guidance comes through MCP briefs. Sync does not reload guidance already
held by a live conversation: verify the updated files, and consume them at the next
supported onboarding boundary, without forcing a clear or reloading skills on ordinary wakes.

### Codex pre-check-in bootstrap

For Codex startup, resume or `/new`, use the bounded bootstrap from the verified serving
installation before the first MCP check-in:

```bash
node "$codorq_recovery_root/dist/index.js" codex-bootstrap --help
node "$codorq_recovery_root/dist/index.js" codex-bootstrap --workspace <workspace-id> --roles dev,reviewer
```

Require command-specific help headed `Usage: codorq codex-bootstrap`; generic CLI help
means this installation lacks the command. Stop and report its selected path/version.

The CLI derives its caller PID and live pane through process ancestry. It never registers
locally or binds an MCP transport. Follow its returned `nextCall.tool` and arguments on
**your own original interactive MCP transport**:

- `mode: "existing"`: the sole unreplaced Codex pane owner is authorized through the existing
  identity proof mint. `workspace_my_work` consumes the single-use proof before returning
  continuation and work. Existing identity, recorded session and roles stay unchanged;
  `--roles` only selects roles for fresh registration. Do not persist or share proof output.
- `mode: "fresh"`: a process-owned live pane has no unreplaced owner, including legacy pane
  coordinates and other workspace reservations, and no recorded current conversation identity.
  The current `CODEX_THREAD_ID` must be exported; inherited launch identity hints prevent fresh
  registration. The CLI prepares `agent_register` with this current thread, verified top-level
  `primaryPaneId` and requested roles. Require the response's canonical identity and verified
  `boundPane`, with no `needs_rebind` or binding warning, before `workspace_my_work`. Registration
  rechecks conflict/reclaim guards; a race refusal requires recovery, never a replacement retry.

For existing identities, `CODEX_THREAD_ID` takes precedence over the managed launch's older
`CODORQ_SESSION_ID`; `--session <current-thread-id>` is available when the current thread is not
exported. A changed thread is accepted only when mint verifies the recorded client process.
A resumed conversation with missing session/binding rows remains a recovery case if any
conversation identity record survives. Notify is post-turn telemetry, not pre-turn proof.

A denied process probe returns `process_table_unavailable` and `scoped_own_process_retry`.
Request narrowly scoped native approval for the same bootstrap command in your own pane,
then retry once if approved. A readable chain outside every pane returns `no_owned_pane` and
`inspect_detached_executor`, including after an explicit `--no-daemon` launch. Record the actual
client version/start command, new versus resumed thread, and client/tool-executor ancestry.
Compare a genuinely new local conversation with an existing-thread resume while preserving
running work and the shared daemon. A flag alone is not proof or a demonstrated cure. Restore
process-owned execution before onboarding; do not repeatedly resume, register, choose a focused
pane, borrow a PID/proof, change global client configuration or restart the daemon to bypass a
refusal. Missing tmux evidence, ambiguous owners, foreign workspace/family and unverifiable
thread continuity also remain refusals.

Source fixtures validate the preparation and identity guards. The installed-client release gate
still requires an actual newly launched pane to register, bind, apply roles and check in against
the exact candidate build, plus existing-thread resume without duplicates. Source tests, CLI
help and a historical screenshot cannot substitute for that gate. Identity-only configuration
retains private permissions and skips auxiliary startup writes and peer-state migration.

Clients without a `SessionStart` hook (Codex, Antigravity) that reconnect while their identity is
still live mint the proof themselves from inside their pane, then call this tool:
`node <Codorq runtime root>/dist/index.js identity-proof-mint --workspace <id> --agent-id <id>
--tmux-pane "$TMUX_PANE" --session <live runtime session id>`. The same checks apply. Clients that
bind through `agent_register` or `session_start` on the same transport do not need this tool.

For an expired Codex identity in its original pane, use that exact command with the session id
already recorded on the agent, then pass the returned proof to `identity_adopt` and run
`workspace_my_work`. This recreates a missing runtime-session row without changing the agent id.
A `transport_dead` binding can recover in its exact recorded stable pane with the same session
id and a minting process proven inside that pane. It can also move after a verified unplanned
restart, even if tmux has recycled the old pane number for an unrelated shell. The runtime must
prove that the source lifetime ended using one of these local evidence sets:

- The kernel boot time is strictly later than both the recorded process start and binding creation,
  and the session's recorded machine identity is this machine. A reused PID cannot resurrect a
  pre-boot process.
- The recorded PID is definitely dead (`ESRCH`), the destination uses the exact recorded tmux socket,
  and its server started strictly after the process start, binding creation and binding heartbeat.
  The session's recorded machine identity must also be this machine.

The machine identity is stamped by the runtime when a runtime session starts, never taken from
caller input: the macOS `IOPlatformUUID` or the Linux `machine-id`, stored in
`sessions.host_machine_id`. The hostname is not evidence: macOS renames hosts across reboots, and
two machines can share one. A local PID lookup or an identical tmux socket path cannot prove ownership on another machine. A row
without a recorded machine identity, a different one, or an unreadable local one fails closed.

The same workspace, agent and conversation/session must still own the unreplaced binding and
canonical session. The caller must run inside a successfully inspected live destination, which
must have no current owner in any workspace. Boot/server evidence is rechecked under the identity
lock before mutation. Original roles, identity and durable work are preserved; recovery does not
grant or transfer lead authority. Missing process-start/host/socket evidence, failed probes, a live
incumbent, or ambiguous current ownership do not authorize a move. Older rows without socket
provenance can use the verified host-reboot path, not the tmux-only restart path. A missing session
row still supports only the existing exact-same-pane fallback. Planned-offline sessions still
require their manifest lease, and `replaced` bindings remain refused.

An identity expired with `bound-session-process-dead` keeps its detached session row (agent link
cleared) and its `transport_dead` binding. That row is still this identity's process evidence, so
the same conversation recovers through the rules above: in its own pane, or in a new pane, even when
tmux reused the old pane number. For a pane move, the reaper's expiry is itself the proof that the
source process ended, but only for a session this machine ran: the reaper checks the PID on the
local machine, so its verdict says nothing about a process elsewhere. It applies only when the
recorded machine identity is this machine, the agent, session and binding name the same session, the
session is `detached`, the binding is `transport_dead`, and the binding was not seen after the
expiry. The destination checks above still apply. Other expiry reasons are unchanged.

Another identity's unreplaced destination reservation is not automatically retired by this proof,
even if it appears expired. Recover that identity in its own destination first, or have the operator
explicitly retire the conflicting reservation. Source death never grants another agent's slot.
One exception: a reservation whose session this machine ran, recorded on the same tmux socket and
last seen before that socket's current server started, named an earlier pane with the same number
(tmux reuses pane numbers only across a server restart), so it does not block the destination. A
reservation from another or unknown machine, without socket provenance, or seen during the current
server lifetime still blocks.

#### Unproven origin: approved replacement identity (migration)

There is no automatic cross-host or unproven-origin recovery. When minting refuses because the old
origin cannot be proven (for example a row written before machine identities were recorded, such
as an identity from before a host rename), the old identity stays expired and is never reclaimed.
The supported path is an explicitly approved new identity that takes over the durable work:

1. The operator records the decision with `approval_create` (old agent id, workspace, new pane,
   reason) and resolves it. A chat message is not approval.
2. In the pane, start a fresh conversation (a resumed conversation of the old identity is refused;
   see the replacement rule above). Its SessionStart hook registers exactly one replacement identity;
   the agent binds to it with the printed `identityProof` on `workspace_my_work` (or
   `identity_adopt`) and never calls `agent_register` manually, so `priorAgentId` and
   `metadata.warmStartFrom` never reclaim the old id. The lead sets the replacement's execution roles
   with `agent_update`.
3. The lead reads the old identity's last structured checkpoint with
   `codorq agent-checkpoint-get --workspace <id> --agent-id <old-agent-id>` and hands it to the new
   identity on its `workspace/<id>/agent/<new-agent-id>` topic.
4. The lead reassigns the old identity's assigned and in-progress tasks to the new identity with
   `task_update` (or `assignmentRecovery` with `replacementAgentId`), citing the approval id in the
   task evidence. Lead authority is never transferred by this path.

Do not use `session-takeover` for this: it moves a live identity between panes on this machine and
does not prove a foreign origin either.

No operator needs to recreate an old numeric pane ID. Use the exact saved conversation/session and
the actual current `$TMUX_PANE`, then mint → adopt → `workspace_my_work`. If the agent tool shell runs
outside tmux, the operator must execute the mint command in the actual agent pane and pass its
result back to the agent. Do not register another identity merely because the transport was lost.
Do not substitute an unrelated Codex thread/session id. `codex-bootstrap` may pass the current `/new` thread only when mint verifies the same recorded client process. An unrelated session change is a takeover:
run `codorq session-takeover-request --workspace <id> --agent-id <id> --session-id <new>`, have the
operator approve it in the Cockpit, close the incumbent pane, then run `codorq session-takeover`
with the approval id. A pane/session mismatch never authorizes `agent_register`.

A resumed Codex thread keeps the session id of the identity it started under, so after a pane
move that id can name a different identity than the one that owns the current pane. The pane
decides: when the pane's unreplaced binding (`live`, `stale` or `transport_dead`) belongs to
another identity, that owner is authoritative, wherever else the conversation's identity was
last seen. Only an owner last seen before the current tmux server started is ignored, because
pane ids restart with the server. `agent_register`, the `agent-register` CLI, Codex
notify startup and `identity-proof-mint` then refuse with `pane_identity_conflict` instead of
reclaiming, moving or replacing the conversation's identity, and never register a third one.
A brand-new or missing session id is no exception: `agent_register` with a `primaryPaneId` whose
unreplaced binding owner is still recoverable (its own in-pane `identity-proof-mint` would succeed)
is refused with `pane_identity_conflict` naming the owner and that mint command, from MCP, the
`agent-register` CLI and the SessionStart hooks alike; `conversationAgentId` is null because the
new session holds no identity yet. Only an owner whose mint reports
`identity_continuity_unrecoverable`, or a replaced binding, frees the pane for exactly one
replacement; any other mint refusal (an unverifiable tmux inspection, a session that is neither
live nor recoverable, a takeover-shaped mismatch) keeps the pane held, because an unproven state
never licenses a duplicate. Naming the owner as the warm-start target reclaims it instead.
`codorq pane-identity-check --workspace <id> --tmux-pane "$TMUX_PANE" --session <thread id>`
reports the same diagnostic read-only. `workspace_my_work` accepts an optional `tmuxPaneId`
(`$TMUX_PANE`): it never authorizes binding, but on an unbound transport it turns
`unbound_caller` into `pane_identity_conflict` naming `conversationAgentId`, `paneOwnerAgentId`,
`authoritativeAgentId` and the exact owner mint command. Recover the owner with that command,
`identity_adopt` and `workspace_my_work`. Exact same-session recovery in the owner's pane also
works when expiry detached its runtime-session row.

Takeover validates the operator approval and incumbent-process safety before writing a mandatory
durable **attempt** audit. Only after that write succeeds is the approval consumed and incumbent
ownership/binding released. An audit-write failure leaves those records unchanged; fix the audit
storage problem and retry with the same approval. Attempt records are not completion records.
Diagnostic logger failure cannot interrupt a takeover whose durable attempt audit succeeded.

### `agent_checkpoint_get`

Requires an already verified MCP transport and `workspaceId`. It retrieves only that transport's own latest checkpoint; public agent/session IDs cannot authorize a read or adoption. Optional `expectedCheckpointId` identifies the record from a prior continuation: a newer record returns `requestedCheckpointSuperseded: true` with the latest content. Large results return a dedicated full-file reference. Missing records return `state: absent`; no checkpoint gate is introduced.

New checkpoints persist an immutable `recordId`, their source runtime session, and a lifecycle cycle ID only after successful own-session acknowledgement. Legacy records retain a deterministic content ID and explicitly report unrecorded session provenance where none exists. Capture receipts verify the actual new per-agent row before reporting `written`; `failed_write` preserves the workspace digest but refuses lifecycle acknowledgement.

Read-only CLI fallback: `node <serving-runtime>/dist/index.js agent-checkpoint-get --workspace <id> --agent-id <own-id> --delivery`. Hooks use this complete delivery before listing assigned work. Codex's in-pane `codex-bootstrap` prepares verified fresh registration or mints existing-identity proof; its first verified `workspace_my_work` supplies continuation before queue instructions.

### `capture_checkpoint`

Capture a workspace last-activity digest (continuity checkpoint).

Use when:
- ending a session (trigger="session_end")
- hitting pre-compact (trigger="pre_compact")
- manual operator removal (trigger="manual_clear")
- capturing high-signal human-readable continuity state (Recent Changes, Open Blockers, Handoffs, Next Steps)

Two layers are written. The workspace last-activity digest always writes. The per-agent
structured checkpoint — the one `SessionStart` re-injects after a compact — is written only when
both hold:

- the call carries at least one structured field (`activeTaskId`, `status`, `touchedFiles`,
  `nextSteps`, `openQuestions`), and
- the runtime can key the row to your backend agent id.

The agent id is resolved from the MCP transport binding, which is persisted on your runtime
session and therefore survives a reconnect or a runtime restart. Only `agent_register`,
`session_start` and `identity_adopt` bind a transport. `actorAgentId` can confirm the bound agent
but never names one: when the transport is unbound, or bound to a different agent, the per-agent
row is not written and the response reports `skipped_unverified_transport`. This stops a fresh
transport from overwriting another agent's continuation checkpoint.

The response reports the outcome explicitly in `perAgentCheckpoint`:

| value | meaning |
| --- | --- |
| `written` | per-agent row stored; compact-resume will re-inject it |
| `skipped_no_structured_fields` | digest only — you passed no structured continuation fields |
| `skipped_unresolved_actor` | digest only — the transport is not bound to an agent; bind it (`identity_adopt` or `agent_register`) and capture again |
| `skipped_unverified_transport` | digest only — `actorAgentId` names an agent this transport is not bound to; bind it (`identity_adopt` or `agent_register`) and capture again |

A `skipped_*` outcome means your continuation state is NOT re-injected after a compact, even
though `ok` is `true`.

**Response shape:** this tool is called immediately before a compact, so it does not echo the
digest it just persisted — doing so re-spends the context you are reclaiming. The default
response is a compact receipt: `workspaceId`, `trigger`, `actorAgentId`, `perAgentCheckpoint`,
`activeTaskId`/`status`, `digestWritten`, `updatedAt`, `persistedCounts` (how many items were
stored per list, zero counts omitted), and a `refs` pointer. `perAgentCheckpoint` and
`actorAgentId` also stay at the top level, so the outcome check above is unchanged. Pass
`detail: "full"` only when a caller genuinely needs the stored digest back. Storage is
unaffected: the complete digest and per-agent checkpoint are always written in full.

Compact-resume re-injection is bounded the same way. `SessionStart` re-injects a continuation
kernel, not the whole checkpoint: at most 5 items per list, 200 characters per item, and 1200
characters across the block, with `… +N more omitted` markers and an
`agent-checkpoint-get --workspace <workspaceId> --agent-id <agentId>` pointer whenever anything
was dropped. Budgets live in `CHECKPOINT_REINJECT_BUDGETS` (`scripts/lib/format-checkpoint.mjs`).

**Acknowledging a lifecycle cycle.** A `codorq-compact:` or `codorq-clear:` directive names a
lifecycle cycle. Pass its `contextLifecycleCycleId` and `contextLifecycleAction` (`compact` or
`clear`) to the same `capture_checkpoint` call that writes your structured checkpoint. The response
then carries `contextLifecycle`: either `{ cycleId, status: "ready", action, next }` with who runs
the command, or `{ cycleId, status: "refused", reason }`. The acknowledgement is accepted only when
all of these hold, and only once:

- this call wrote the per-agent checkpoint (`perAgentCheckpoint: "written"`);
- the caller is the occupant of a verified MCP transport binding, and any `actorAgentId` names that
  same agent;
- the agent, runtime session and current (not replaced) terminal binding match the cycle;
- the action matches, the checkpoint postdates the cycle, and the cycle is still `pending`.

Refusal reasons: `action_required`, `checkpoint_skipped_no_structured_fields`,
`checkpoint_skipped_unresolved_actor`, `unverified_transport_binding`,
`actor_not_transport_occupant`, `no_current_binding_for_session`, `no_written_checkpoint`,
`not_found`, `not_pending`, `workspace_mismatch`, `agent_mismatch`, `session_mismatch`,
`binding_mismatch`, `action_mismatch`, `checkpoint_predates_cycle`. A refused acknowledgement changes
nothing, and the checkpoint itself is still stored.

### `context_lifecycle_resolve`

Lead-only disposition of one context lifecycle cycle (see `docs/user/CONFIGURATION.md` > Context
lifecycle policy). Inputs: `workspaceId`, `cycleId`, `resolution` (`retry`, `retire`, or
`complete`), and an optional `actorAgentId` that must match the transport binding.

The caller is taken from the MCP transport binding and must be the current workspace lead
(`workspace.leadAgentId`); an agent that only carries the `lead` role is refused, as is an unbound
transport. `retry` supersedes the cycle so a fresh one can be issued on the next tick, `retire`
drops it and keeps the cooldown, and `complete` records that the compact or clear was run by hand
(only for a cycle that was already acknowledged). Operators use the equivalent Web route
`POST /api/context-lifecycle/resolve` with the `x-operator-authority: true` header; a body
`actorAgentId` is never authority there. `GET /api/context-lifecycle?workspaceId=…` lists open
cycles.

Automatic cycles missing model, comparable issuing usage or checkpoint evidence show one
**Repair context evidence** item. Verify the observed model and a calibrated current sample before
retrying that exact cycle; its replacement needs a new written checkpoint. Retry clears only the
older directive cooldown across service instances. Retire keeps the delivered directive's cooldown;
manual completion restarts it. None of these recovery notices proves a reset occurred. Once the
model and a calibrated sample are recorded, the runtime retries a model- or usage-evidence cycle.
A checkpointed cycle that remains deferred for the same reason for more than 10 minutes shows one
item naming the pane and the reason.

### `memory_flush`

Append a general milestone note and optionally promote content into long-term memory.

Use when:
- recording a milestone or decision summary
- capturing implementation progress that does not fit into a task status

### `memory_post_status`

Post a durable collaboration status update.

Use when:
- handing work over
- marking a milestone
- publishing a blocker or synthesis result

### `memory_upsert`

Write keyed memory where newest value wins.

Use when:
- storing stable preferences
- recording conventions or policies that may evolve over time

When an append-stream write uses a compatibility scope such as `preferences`, `lessons`, `insights`, `repo`, `session`, or `collaboration` with `projectPath`, Codorq stores it under `memory/<scope>/<base64url(projectPath)>.md` and indexes `projectPath` for workspace-isolated search. The runtime can derive `projectPath` from a saved `sessionId` or `sourceRef.kind="workspace"` when available. Omit `projectPath` only for intentionally cross-workspace global context.

**Handoff reference.** An append-stream write returns `{ "ok": true, "path": "<absolute file path>" }` and no entry id. That `path` names the markdown file shared by every entry of the same scope and project. It does not identify your entry, and `memory_get` refuses it because it is absolute. To hand an entry over, pass its `key` together with the `scope` and `projectPath` you wrote with, and the `topic` if you set one. The reader can retrieve it in two ways.

- **`search_memory`.** This is a full-text search, not a key lookup:

  ```json
  { "query": "review.handoff-format", "scope": "preferences", "projectPath": "/path/to/project" }
  ```

  - Other entries can match too: entries under a key that starts with the same words, and entries whose note mentions the key.
  - Take the result whose `key` equals the handed-over key and whose `archived` is `false`. It carries the newest value written under that key; older values of the key are never returned.
  - Its `snippet` holds the entry's `- note:` line, and its `path` has the form `memory/<scope>/<file>.md#<block>`.
  - Search keeps only the newest result per `memoryType` and `topic`. A newer entry with the same type and topic, written under another key, therefore hides the handed-over entry from search.
- **`memory_get` on the file.** Pass `memory/<scope>/<base64url(projectPath)>.md`, which is the returned `path` made relative to the data directory, or the part of a search `path` before `#`. The newest value of the key is the last block whose meta line has the whole field `key=<key>`: meta fields are separated by ` | `, so the field ends at ` |` or at the end of the line, and `key=<key>-format` belongs to another key. This works even when search hides the entry.

Optional curated bootstrap write:
- Set `curated=true` to target the hard-budgeted curated bootstrap layer instead of the append stream.
- Use `scope=global` for `memory/curated/global.md`; any other scope targets the workspace curated index and requires `projectPath`.
- Promotion must pass `sourceRef={ kind: "memory_candidate", id: "<accepted-candidate-id>" }`.
- The requested key/value/scope must match the accepted candidate's reviewed `metadata.curatedTarget` and summary; accepted candidate ids cannot authorize unrelated curated writes.
- Public MCP callers cannot bypass candidate review with a direct-write flag.
- If the write would exceed `CODORQ_CURATED_MEMORY_BUDGET_CHARS` (default `8000`), the tool returns `curated_memory_budget_exceeded` with current entry keys so the writer can consolidate or replace entries.

### `memory_candidate_create`

Create a reviewable memory candidate from operator, lifecycle, checkpoint, or distillation evidence.

Use when:
- staging a distillation proposal for review
- proposing curated bootstrap memory without writing it directly
- preserving evidence refs and a reviewed target before acceptance

For curated bootstrap promotion, include `curatedTarget` with `scope`, and optionally `projectPath`, `key`, `value`, and `topic`. Creation stages the candidate only; it does not write curated memory.
Use `source="distill"` and `distillRunId` for distillation-generated candidates. Legacy `source="dream"` and `dreamRunId` inputs are accepted only as compatibility aliases.

### `memory_candidate_list`

List memory candidates, optionally filtered by `workspaceId`, `status`, or `distillRunId`. Legacy callers may still pass `dreamRunId` as a compatibility alias.

### `memory_candidate_get`

Inspect a single memory candidate before review.

### `memory_candidate_update`

Review a memory candidate by setting `status` to `accepted`, `rejected`, `superseded`, or `expired`. Include `decidedBy` so the durable audit record names the reviewer.

When a candidate is accepted and has `metadata.curatedTarget` (or `curatedTarget` is provided in the update), Codorq writes the reviewed candidate into curated memory and records both `appliedMemoryRefs` and `metadata.curatedApplied` on the candidate. Rejecting preserves the audit record without writing curated memory.

## 7. Runtime Maintenance

### `runtime-cleanup`

A CLI command that deletes expired disposable artifacts to prevent unbounded growth.

Scope includes:
- Antigravity/OpenCode or other family-specific tmp chats and tool outputs
- Channel/event caches
- Payload caches
- Diagnostics bundles

The cleanup is configurable via environment variables (`CODORQ_CLEANUP_*`) and defaults to safe retention periods. Run with `--dry-run` to see what would be deleted without making any changes. This command never deletes durable state (such as the database, config, or active session files).

## 8. Recommended Tool Sequences

### New workspace session

1. `workspace_bootstrap`
2. `search_memory` for collaboration or repo scope if needed
3. `task_graph` if the plan structure matters

### Lead planning pass

1. `workspace_bootstrap`
2. `task_graph`
3. `task_create` for missing work items. Use priority 0..4, where 0 renders as P0 and is highest.
4. `task_dep_add` for blockers
5. `task_update` to release ready work

### Developer execution pass

1. `workspace_bootstrap`
2. `task_update(status="in_progress")` only when starting implementation in the same turn
3. implementation work
4. `task_update(status="ready_for_review")`
5. `memory_post_status` or `memory_flush` when useful

### Review pass

1. `workspace_bootstrap`
2. `task_update(status="review_in_progress")` only when starting review in the same turn
3. `review_finding_create` for issues
4. `task_update(status="changes_required" | "ready_for_qa")`

### QA pass

1. `workspace_bootstrap`
2. `task_update(status="qa_in_progress")` only when starting QA in the same turn
3. execute checks
4. `qa_result_add`
5. `task_update(status="qa_failed" | "tested")`; `"done"` only for `completionPolicy: "non_git"`

### Mainline integration pass (lead, after QA pass)

QA PASS leaves Git-delivered work in `tested`, routed to its implementer or a lead-set `integrationOwnerAgentId`; only the lead moves it `tested -> done`. In a clean dedicated integration worktree (never the operator's shared/dirty checkout):

1. Integrate all compatible accepted candidates serially onto canonical main as one batch, keeping each task's commits; resolve only genuine conflicts and never waive dependencies or holds.
2. Validate the combined result once: the focused checks plus `npm run typecheck`.
3. Fast-forward or commit canonical main to the verified result, push once and observe one hosted CI; record the resulting commit and checks on each task.
4. The next task begins only from that resulting verified main commit. Each task's runtime lane is still claimed and released lawfully; serial does not mean one CI per leaf.

<a id="delivery-completion-contract"></a>

### Delivery completion contract (`tested` -> `done`)

Open blocking review findings refuse entry into `ready_for_qa`, `qa_in_progress`, `tested` and `done` immediately, even after a QA PASS and before the scheduler sweep.

QA PASS on Git-delivered work (code, docs, tests, assets, skills, evidence destined for the repository) moves `qa_in_progress -> tested`. `tested` is not terminal and not complete: the task routes to a live recorded implementer, or to a lead-set `metadata.integrationOwnerAgentId`, with implementation `requiredRoles`; with no live owner it stays unassigned until the lead names one. Unowned `tested` work is never a role-ready claim: it is not listed in `readyForMyRoles`, and neither the idle-wake fan-out nor wake-delivery recovery hands it to another agent. The lead gets one completion attention item. Dependents still unblock only at `done`.

- **Evidence updates.** For Git work (`completionPolicy: "git"`, or an evidence commit without an explicit `"non_git"` policy), a partial `metadata.evidence` object preserves omitted `commit` and `branch` fields. Other evidence fields retain replacement semantics: include report/check fields you still need. For example, `{ evidence: { reviewCommit: "<SHA>", reportPath: "review.md" } }` augments the stored candidate identity; `reviewCommit` never becomes its authoritative `commit`. Explicit identity deletion is refused. Review cannot replace the candidate; return it to `in_progress` for implementation, then review and QA again. Unclassified report-only work and explicit non-Git tasks retain ordinary evidence replacement semantics.
- **QA binding.** Review approval (any move into `ready_for_qa`) freezes `evidence.commit`/`branch` as `metadata.reviewedCandidate`. Git approval requires a full 40- or 64-character hexadecimal object ID and a valid branch ref; missing, abbreviated or moving revisions are refused before persistence. A Git QA round with a missing or incomplete approval snapshot is refused, even if its current evidence is complete: return through implementation and independent review instead of backfilling QA approval. Such `ready_for_qa` work, and work whose snapshot names a different commit or branch than the current evidence, is also not dispatched, offered in `readyForMyRoles` or assigned by the role-ready fan-out, which applies the same executability as the pull queue (coordination containers such as `executionReady: false`, a summary child still awaiting the lead's approval (`parentSummaryTaskId` set and neither `executionReady: true` nor `planStatus: approved`), and waiting-for-human work are refused too, recorded as `not_executable_for_assignment`). The only writes such a round accepts are the lead's administrative ones: a `task_update` by the lead that changes neither status nor metadata, such as `releaseExecution: hold`, succeeds and leaves the candidate unapproved. So does a reparent by the verified current workspace lead (active, in the task's workspace and recorded as its lead) that keeps the status and changes only `parentTaskId`/`summaryTaskId`. That reparent also skips the assignee liveness and role check when the assignment is unchanged, so an old row whose assignee has left or whose roles changed can still be moved, with its status, hold, assignment and candidates kept; a legacy routing-only assignee is still promoted with its `assignmentAdoptedFromRouting` stamp, as on every write. Any other metadata, a status change or a changed assignment keeps every guard, and other agents, including lead-role agents that are not the workspace lead, get no exemption. For a legacy row with no `metadata.workspaceId`, the task's workspace is taken from its own list (`<namespace>::workspace-<id>` in this namespace, for an existing workspace); recorded metadata always wins, and a list naming another workspace grants that workspace's lead nothing over it. Until QA passes or fails, the identity cannot change, neither by a metadata write nor on the transition itself. A `qa_failed` Git task can move straight to `tested` only as a same-candidate QA addendum: the review-approved candidate is unchanged, the latest QA result recorded after its latest move into `qa_failed` is a PASS by an agent other than the implementer and reviewer (a PASS from before the failure does not count), the move is made by that QA agent or the lead, no blocking finding is open and the task is not held. A new QA result and its order marker are recorded together in the task event history. Event order resolves equal timestamps. An older result without a marker needs a strictly later timestamp. Any other change after a QA failure still goes `qa_failed -> in_progress` for implementation, review and QA. When the lead held such a task `qa_failed -> blocked` (for example while an environment-only QA gate waits for a browser), the same addendum may move it `blocked -> tested` under the same rules, but only when that hold is the task's latest status change in the durable history; the original review approval, the FAIL and the candidate are kept as they are. Any other blocked task, including one blocked again after rework started, resumes through `ready`. `qa_in_progress -> tested` (and a non-Git `-> done`) needs a QA result recorded in the current QA round (since the latest move into `ready_for_qa`). The latest one must be a PASS by an agent other than the implementer and reviewer, unless that actual QA author has a valid explicit task-stage exception (or the existing solo policy applies). The runtime then writes `metadata.acceptedCandidate` (`commit`, `branch`, `qaResultId`, `qaAgentId`, `acceptedAt`). Callers cannot set either snapshot, and while the task is `tested` its identity stays fixed; rework goes `tested -> in_progress`, which drops the acceptance.
- **Policy.** `metadata.completionPolicy` is `"git"` or `"non_git"`. Without a policy, a QA PASS to `tested` needs `evidence.commit`; with neither, the transition is refused rather than guessed. `"non_git"` closes `qa_in_progress -> done` directly and needs `metadata.nonGitResultRef: { kind: "qa_result" | "finding", id }` naming an existing PASS QA result or accepted review finding of the same task. Only the lead sets `"non_git"`, `metadata.deliveryPolicy` and `metadata.integrationOwnerAgentId`; anyone may state `"git"`. The seated workspace lead may set `completionPolicy` on a task another agent holds an active claim on, if that write changes nothing else; the claim, QA lineage and evidence stay with the owner, who still makes the completing transition.
- **Delivery policy and plan.** `metadata.deliveryPolicy: { repository: "workspace", requires, targetRef }` identifies the task workspace repository and target branch. `requires` orders the receipt steps from `push`, `ci`, `deploy`, `package`; duplicate steps are refused. The default remains `{ requires: ["push", "ci"], targetRef: "refs/heads/main" }` for legacy records. The operator UI projects this policy, task `dependsOn` prerequisites, accepted candidate, integration owner, and `deliveryReceipt` into a read-only plan with next step and blocker. Repeated reads or tested wakes do not create another plan or assignment. A gate in `requires` cannot be `not_required` in the receipt. An explicitly local-only Git integration may use `requires: []`; the accepted candidate must still be integrated into `targetRef` and verified on the serial lane. Developers prepare local integration commits and checks, then follow the workspace's configured authorizations for any remote push; neither `tested` nor a receipt authorizes push by itself.
- **Choose before execution.** Select the final destination during planning or task creation. `non_git` is for an agreed local or non-repository result, including code with no repository destination; repository-bound code, docs, tests, skills and assets use `git`. The distinction is destination, not artifact type. The implementer and QA agent cannot self-declare `non_git` to bypass delivery. See [Task completion and delivery](TASK_COMPLETION_AND_DELIVERY.md) for examples and operator UI behavior.
- **Serial integration lane.** One `tested` task per workspace integrates at a time, and the lane belongs to that task. It is claimed with a metadata-only update `deliveryReceipt.integration.state: "in_progress"`, by the integration owner, by the lead (held for the task's owner), or on an unowned task by an implementation-role agent, which also takes ownership. The runtime records `metadata.integrationLane` (`holderAgentId`, `claimedBy`, `candidateCommit`, `claimedAt`) and refuses a claim on any other task while one is held, naming it. The claim is checked inside the write transaction: SQLite `BEGIN IMMEDIATE`, PostgreSQL advisory transaction lock. A reassigned or recovered owner inherits the lane. Leaving `tested` releases it, as does the lead writing `deliveryReceipt.integration.state: "released"`. While `tested`, only the owner or the lead records delivery progress, and only the lead reassigns it. `tested` is a scheduler wake status: its owner is woken like any waiting stage, and a pin to an expired owner is recovered to unassigned for the lead, not re-dispatched to a bystander. Only the integration owner is woken: a lead-set `integrationOwnerAgentId` outranks a stale assignee such as the historical implementer, and once `deliveryReceipt.integration` records a `targetCommit` or `state: "released"` no worker is woken for it any more, since only the lead's close remains and lead attention carries it. The final send re-reads the task, so a change between selection and delivery refuses with `tested_delivery_not_owned` or `tested_already_integrated` before any terminal write; the task stays `tested`.
- **Lead close.** Only the lead moves `tested -> done`, on a task holding the lane, with a valid `metadata.deliveryReceipt`:
  - `candidate`: `commit` equal to `acceptedCandidate.commit` (and the unchanged `evidence.commit`); `qaResultId` equal to `acceptedCandidate.qaResultId`, still a PASS.
  - `integration`: `targetRef` equal to the policy target, `targetCommit`, and `method` `"ancestor"` or `"mapped_cherry_pick"`. The latter needs `mapping.candidateCommit` (the accepted candidate), `mapping.integrationCommit` and `mapping.approvedBy` equal to the closing lead.
  - `integration.verification` (optional): `{ mode: "reported", reportedBy, reportedAt, refs }` for integration observed by the lead or an external system (merged PR, pipeline run). The close then runs no Git and needs no workspace repository; it requires full `targetCommit` (and `mapping.integrationCommit`) object IDs, at least one reference in `refs`, a `reportedBy` other than the task's implementer or its verified rework implementer (the agent whose commit-bound finding verification produced the accepted candidate), and the runtime-stamped `recordedBy`/`recordedAt` of whoever wrote the report through `task_update` (caller-supplied stamps are replaced; an unchanged resend keeps the original). Every other receipt rule and required gate still applies. Without `verification`, the runtime re-reads the target ref, ancestry and push from the workspace repository as before.
  - `push` (when required, or when reported): `state: "verified"`, `remote`, `ref` equal to the target, and `oid` equal to `targetCommit`.
  - `ci` (when required): `state: "passed"`, `runRefs`, and `commit` equal to `targetCommit`.
  - `deploy` (when required): `state: "verified"`, `target`, and `commit` equal to `targetCommit`.
  - `package` (when required): `state: "verified"`, `version`, `digest`.
  - `cleanup`: `state: "retired"` with a `worktreePath` that no longer exists; `state: "no_worktree"` with a `reason` and `approvedBy` equal to the closing lead; or an explicit current-lead-approved `state: "retained"` for a source copy that remains present.
  - A retained cleanup requires absolute `worktreePath`, full accepted `sourceCommit` and `sourceBranch`, concrete `reason`, `ownerAgentId` equal to the recorded source owner, `nextAction` describing the cleanup action/trigger, and `approvedBy` equal to the current workspace lead. Only that verified active lead can approve/change retention on an existing tested task. The runtime verifies the original stored task and source-evidence paths, permitted owner layout and actual present repository root/HEAD/branch; approval cannot replace those original paths in the same write. Missing or mismatched facts refuse. Both known standalone and linked source copies qualify without moving, registering, archiving or deleting anything. When the task has no top-level `metadata.worktreePath`, only the original source named by its source evidence qualifies (every evidence path resolving to it): a standalone clone with its own `.git` at that exact path, or a linked worktree registered in a real owner-laid-out standalone clone that is not the workspace checkout, whose `.git` file and the clone's `worktrees/<name>/gitdir` name each other. A clean standalone clone may hold another tested or done task's QA-accepted branch and commit at HEAD, when that task records the same path and this task's accepted branch still points exactly at its accepted commit. In every case both the approval write and the close must come from the transport-bound lead: `task_update` with the lead's own `actorAgentId` on the lead's bound session, as for shared custody. A named `actorAgentId` alone is refused. Retention satisfies only cleanup; every other required receipt, hold, review and QA condition remains. The close rechecks the source, and the delivery plan/release report retain the reason, owner and next action even after `done`. A later receipt replacement cannot silently erase retention; actual retirement of the same source discharges that follow-up. No new configuration or cleanup command is required.

- **Coordination containers.** A summary task (`isSummaryTask`) that passes review and QA reaches `tested` without `acceptedCandidate`, because the QA PASS snapshot is recorded only for leaves. The lead closes such a container `tested -> done` against its own facts: the summary flag already stored before the closing write, no `acceptedCandidate`, and a QA PASS as the latest result of its current QA round (since its latest move into `ready_for_qa`; an older-round PASS or a later FAIL does not count). It needs no integration lane or `deliveryReceipt`, and closing it closes no child: every Git leaf keeps its own receipt requirement. Setting the flag in the closing write, or a task QA accepted as a leaf, keeps the leaf rule above.
- **Verification.** The runtime re-checks read-only in the workspace repository. `evidence.repo` may only select one of the workspace paths. It resolves `targetRef` and requires it to equal `targetCommit`, and checks that the integrated commit is an ancestor. Only when the receipt records `push` with `state: "verified"` and a `remote` (always the case when the policy requires `push`) does it also check that the local `refs/remotes/<remote>/<branch>` equals `targetCommit` (fetch after pushing). A local-only policy (`requires: []`) records no push, so no remote-tracking ref is read. A missing repository, ref or commit refuses the close. It never fetches, pushes, merges or deletes as a side effect of a status write.
- **Worktree cleanup.** `codorq task-worktree-retire --workspace <id> --task <id> --agent-id <owner> --path <worktree> [--dry-run]` is for the lane holder and owner of a `tested` task only. It refuses before touching anything unless all of these hold:
  - the tree is a real, owned, linked (non-shared) worktree: `<worktree root>/<agentId>/<name>` in the workspace's permitted root (container `worktrees/` or project-local `.worktrees/`), or one level inside a directory naming this task (`<agentId>/<taskId or its 8+ character prefix>/<name>`, never a deeper path or another task's directory), or an older tree one level inside a directory named after its inputs (`<agentId>/<composition name>/<name>`) only when the task's own implementation evidence (`evidence.worktree` or `evidence.worktreePath`) and its durable `metadata.worktreePath` both resolve to exactly that tree, or the legacy `<base>/<workspaceId>/<agentId>[-suffix]` under `~/.codorq/worktrees`. An explicit `--base-dir` replaces both with that legacy base;
  - its actual root matches the task's durable `metadata.worktreePath`, and its common Git directory and registration match the workspace primary repository, or another repository path the workspace explicitly registers whose own common Git directory is exactly the tree's. `evidence.repo`, an enclosing project directory, a relative path or a clone's origin never select that repository, and relative evidence paths and the worktree root stay based on the primary. Missing binding or an unregistered foreign clone refuses, even with the same branch and commit;
  - it has the task's accepted branch checked out in that repository, at the accepted candidate;
  - it is clean;
  - no other open task uses that branch;
  - every process working directory could be inspected, and none is inside the tree (an incomplete `lsof` refuses).

  It records `cleanup.state: "retiring"` through the normal authorized task write first, then re-reads the task, lane, owner, workspace repository and recorded tree identity. The path, common Git directory, linked Git directory and HEAD must remain the same. Then it runs a non-force `git worktree remove`, keeps every branch, and records `retired`, `retire_refused` or `retire_failed`.
- Tasks closed before this contract keep their history; their delivery evidence is simply unknown. Nothing is reopened or relabelled.

### Shared retained-source custody

The default retained receipt requires the checked-out branch and HEAD to match the accepted source exactly. A shared serial-composition repository can use `custodyMode: "shared_serial_composition"` after independent documentary recovery. The target and one to eight distinct QA-accepted peers must share the original durable and source-evidence path, recorded source owner and accepted branch. Recover a missing original durable path in a separate audited write before requesting custody approval.

1. On the requester's verified MCP transport, call `approval_create` with `requestType: "shared_source_retention_v1"`, the requester's own current agent, workspace and session, and a finite UTC `expiresAt` up to 24 hours away. Omit `metadata`. The `description` contains compact JSON in the exact order below, without extra keys or whitespace. Use lowercase full Git object IDs and SHA-256 digests. The workspace and expiry in the description must match the approval fields. Sort peers by `taskId` and artifacts by `path` in code-unit order. Include at least one artifact per candidate, up to 24 in total. Each file is a regular file of up to 2 MiB under the workspace evidence directory and its path is relative to that directory.
2. The named current reviewer examines those exact saved bytes and documentary artifacts, verifies the original tuple, and calls `approval_resolve` on their own MCP transport with `status: "approved"` and only `metadata.attestationDigest`, the lowercase SHA-256 of the saved description's UTF-8 bytes. The reviewer must be distinct from the requester, current lead, and documented source contributors of the target and every peer. Approval stores the decision separately from caller metadata. The old documentary copies support prospective recovery of custody.
3. While the task stays `tested`, the current transport-bound lead uses `task_update` with their own `actorAgentId`. Keep the existing delivery receipt fields and add the exact shared cleanup fields `custodyMode`, `attestationId`, `attestationDigest`, `observedHead`, `observedTree`, and `observedAt` alongside the ordinary retained fields. `observedAt` is a current UTC ISO timestamp with milliseconds, on or after the attestation decision. Preserve the original accepted `sourceCommit`, `sourceBranch`, owner and path. The observed full HEAD/tree name the present repository state.
4. Close in a separate task update before expiry. The server reloads the stored attestation, current authorities, exact reviewed/accepted task and QA rows, and documentary hashes. At both lead approval and close, the original durable and source-evidence paths must still name the attested physical repository path. A redirected parent fails this check even if the branch, HEAD and tree match. The accepted commits must remain ancestors in the retained repository. The accepted and observed identities remain visible in delivery reporting.

```json
{"version":1,"basis":"independent_documentary_recovery","workspaceId":"<workspace>","reviewerAgentId":"<reviewer>","expiresAt":"<UTC deadline>","target":{"taskId":"<target>","commit":"<accepted commit>","tree":"<accepted tree>","qaResultId":"<QA ID>"},"peers":[{"taskId":"<peer>","commit":"<peer accepted commit>","tree":"<peer accepted tree>","qaResultId":"<peer QA ID>"}],"ownerAgentId":"<source owner>","worktreePath":"<absolute physical original path>","sourceBranch":"<original branch>","artifacts":[{"taskId":"<peer>","path":"peer/original.json","sha256":"<digest>"},{"taskId":"<target>","path":"target/original.json","sha256":"<digest>"}]}
```

Shared retention requires a Git executable that supports `--no-lazy-fetch`. If the Git on the runtime's PATH rejects that option, Codorq tries `/usr/bin/git` with the same read-only flags. If neither supports it, shared retention fails with a diagnostic. Set the serving runtime's PATH to use a compatible Git on hosts without one at `/usr/bin/git`.

An older QA PASS without a recorded candidate commit qualifies only for the exact preserved historical shared-composition task, QA and commit bindings admitted by this workflow. The prior review, acceptance and QA exception remain recorded. A declined, expired, altered or unbound attestation, changed artifact, divergent repository or unknown custody mode refuses the shared receipt. Retaining the repository and accepted history grants no cleanup authority.

### Cross-owner retained-source custody

When a QA-accepted source clone physically resides under a different agent's worktree layout than the recorded revision implementer (while preserving original implementer, reviewer, QA, and accepted source identities intact), the current transport-bound active workspace lead may record `deliveryReceipt.cleanup.custodyMode: "cross_owner_custodian_v1"` while the task stays `tested` (before closing `done`). Alongside the standard retained fields (`worktreePath`, `sourceCommit`, `sourceBranch`, `ownerAgentId` set to the physical custodian owning the directory layout, `approvedBy`, `reason`, `nextAction`), `cleanup` must include `originalOwnerAgentId` matching the recorded source owner (and differing from `ownerAgentId`) and `custodianEvidence`: `{ basis: "independent_physical_custody", artifacts: [{ path, sha256 }], recordedAt }`. Every artifact path must resolve to a non-symlink regular file inside the workspace or legacy root whose SHA-256 matches `sha256`. Default retained-source validation without `custodyMode: "cross_owner_custodian_v1"` continues to reject owner/layout mismatches.

### PR review pass

1. `pr_review_start` with `workspaceId`, `prUrl`, `actorAgentId` (and optional `reviewerCount`, branch/range/ticket metadata)
2. Reviewer agents pick up the scoped child tasks through `readyForMyRoles.reviewer`
3. `review_finding_create` per issue against the relevant child task
4. `task_update(status="changes_required" | "ready_for_qa")` on each child task as it closes
5. Lead consolidates the final approve/request-changes recommendation on the summary task

## Context reset receipts

The verified `workspace_my_work` check-in delivers `continuation` before queue instructions: the complete latest own-agent checkpoint, or an explicit `cachedPath` for a large record. Read it completely before resuming or claiming work. Use the transport-bound `agent_checkpoint_get` fallback if the file expired; `expectedCheckpointId` reports when a newer record superseded it. Memory digest line references and bounded hook summaries do not count as restoration. Reconcile stale, prior-session or superseded continuation with current durable tasks; it never binds identity or grants claim authority. An absent checkpoint is explicit and does not require a new checkpoint or operator attendance.

Verified reset events reconcile matching context lifecycle cycles automatically. Native compact records are read from a bounded 32 MiB source tail, and Codex collector diagnostics retain the sanitized reset outcome independently of measured usage. Compact requires an explicit client transcript/rollout boundary with a fresh event timestamp; clear requires the installed SessionStart hook, session rotation and the same client process lifetime. Low usage, slash delivery and pane coordinates alone do not prove a reset. Missing or mismatched evidence leaves the cycle for operator/lead disposition. When a Codex rollout uses a different native ID from the canonical runtime session, reconciliation additionally requires the current bound provider process to own exactly one rollout under the supported Codex sessions root. A Node launcher may resolve only its single direct Codex child. Bounded read-only process/open-file probes and process, source and binding rechecks must succeed; unavailable or ambiguous evidence reports `reset_source_unverified`. Notifier IDs, filenames and retained native aliases alone cannot authorize this mapping. The canonical lifecycle scope and explicit event ordering remain unchanged, including after uncertain command submission; session metadata is not rotated. See [context lifecycle policy](CONFIGURATION.md#context-lifecycle-policy-workspacemetadatacontextpolicy) for native autocompaction limits and recovery.

Unacknowledged `lead_completion_attention` records also contribute to the lead-action decision after a scheduler process starts. The scheduler and lead check-in use the same logical-agent ledger acknowledgement boundary; a reopened task is no longer a completion to integrate. The decision exposes at most ten completion identities plus a total when needed. This attention does not make completed tasks executable for workers or override cooldown, review findings, assignment roles, or separation of duties.

**Codex notify ownership:** without verified pane evidence, notify does not create an agent or
restart channel presence. It may reuse an active matching thread identity; an absent identity
produces a diagnostic. Thread-only telemetry does not renew liveness. Recover from the owning
pane with `c` and the existing identity, never by registering from shared-daemon ancestry.

Scheduler wake recovery is scoped to the task assignment that received the wake. An abandoned wake is terminal and performs no further task writes or assignment removal. Recovery checks the current owner, stage and recorded assignment generation; older wakes cannot clear a later review or QA assignment. A successful scheduler write advances the in-memory graph row version for subsequent same-cycle assignment, while stale concurrent writers still lose the status/version compare-and-swap. Release holds, separation of duties and the single Enter recovery limit remain in force.

## Workspace UI evidence metrics

`GET /api/workspaces/summaries` adds `metrics` beside the compatible raw `taskCounts`. The projection counts executable leaves using the workspace evidence window and shows `executing`, `stalled`, `awaitingEvidence`, `unobserved`, `lastEvidenceAt`, delivery-proven/recorded-complete/tested totals and `asOf`. This read-only projection uses task-linked evidence, never scheduler `updatedAt` or pane liveness, and does not replace the watchdog's pane-aware recovery decisions.

`GET /api/tasks/graph?namespace=work&listId=...&includeMetrics=true` adds `metricAsOf` and complete compact `metricEvents` for task creation and changed statuses, bounded by that time. It excludes metadata-only writes in SQL for SQLite and PostgreSQL; the ordinary recent `events` feed remains bounded. Without the opt-in, complete history is omitted. The Overview uses the complete source only within its current workspace/release membership, with inherited root membership matching Releases.

Seven-day cycle samples cover currently completed executable leaves whose latest recorded completion falls in the window, from their first implementation claim through rework. Median and nearest-rank p90 describe recorded completion, not verified delivery. First-pass samples use the first review or QA exit in the window, with review `ready_for_qa` as pass and `changes_required` as failure, and QA `tested`/`done` as pass and `qa_failed` as failure. A task's creation record and matching stage entry must be present; incomplete origins and other exits are excluded. Zero eligible samples show unavailable. Current membership does not claim historical release membership.

A delivery-proven count is a historical recorded-receipt projection: accepted candidate, QA result binding, integration, required push/CI/deploy/package gates and cleanup must be present and consistent. It does not rerun Git, CI, deployment or installed-client validation on a UI read. Independent review/QA and serial lead promotion still gate live delivery. Token consumption, pricing/cost and utilization are unavailable; current context pressure is a separate snapshot.

Manual context reset reminders: a written checkpoint acknowledges the request, not the reset. An `awaiting_operator` `/clear` or `/compact` cycle remains in the Cockpit operator action inbox and workspace lifecycle checks with the named agent, pane, requested action, latest measured usage (including its sample timestamp) and request age. Terminal output and ordinary check-ins do not dismiss it, and assigned work and normal wakes continue. The runtime posts operator reminders to the workspace Instructions feed and configured notification backends using `contextPolicy.cooldownMinutes` (default 20 minutes; reminders have a one-minute minimum even when directive cooldown is zero). Reminder timing and hard-threshold escalation are stored on the same cycle and survive restarts. Fresh calibrated usage at `hardPct` raises operator attention immediately after acknowledgement; stale measurements never prove a reset or a new hard escalation. No repeated checkpoint, duplicate cycle or advisory slash-command injection is required. In **Admin → Context policy → Open lifecycle cycles**, complete only after verifying the actual reset, use Retire for an explicit dismissal, or Retry for a new request. Verified reset receipts, explicit disposition, identity replacement or disabled family policy stop reminders. Acknowledged manual requests no longer expire automatically after 24 hours. Automatic mode still uses the existing checkpoint-gated capability allowlist.


### Scoped operator holds

Use Cockpit **Operator holds** for runtime/Group scope, Workspace Control for one workspace, or Admin Overview for any scope. Review the target and family selection before confirming. Draining prevents new work while existing claims reach a safe handoff; paused means no covered work remains in flight. Source scope, families, reason and in-flight count remain visible. Resume ends only the selected hold; inherited holds and other workspace/family/agent/release controls remain in force. See [Operator holds](USER_MANUAL.md#operator-holds).
### Configured agent names

The local Admin configuration API accepts `agentNames` as an ordered array and returns `config.agentNamePool` with names, defaults, source, file path and any external-file error. The list is installation-wide and affects new automatic registrations without a restart. Agent MCP IDs and identity-proof authority remain unchanged. See [the naming configuration](CONFIGURATION.md#automatic-agent-names).

### Optional WezTerm workspace window titles

Native window titles require the opt-in formatter in the [WezTerm setup guide](WEZTERM_WINDOW_TITLES.md). Agent pane labels and workspace tab labels remain separate. The read-only `scripts/wezterm-title-setup.mjs` helper prints a configuration recipe; it does not activate it or edit user files. Preserve the first existing `format-window-title` handler by composing `format(tab)` into it. Validate native title bars and Window menus separately from source/build checks.


## Family onboarding deployment gate

Fresh `agent_register` returns a runtime session and authenticates its original MCP transport. Missing pane evidence remains `needs_rebind`: run `node <serving-runtime>/dist/index.js terminal-evidence` in the client tool shell, then `session_start` on that same transport with the returned runtime `sessionId` and process-owned `primaryPaneId`. This read-only CLI ignores inherited pane hints and never uses the focused pane. A shared tool process outside the pane is refused. Reconnected identities require an in-pane single-use proof; public IDs, stale session errors and empty queues never authorize a replacement registration.

`npm run check:onboarding` verifies deterministic startup, explicit roles/model, binding, authenticated check-in, warm resume and negative ownership cases for Codex, Claude, Antigravity and OpenCode. It does not verify installed clients. After building the exact candidate, `CODORQ_ONBOARDING_REPORT=/absolute/report.json npm run check:deployment` additionally requires the installed-client report described in [Preflight Smoke Matrix](PREFLIGHT_SMOKE_MATRIX.md). Recipient packaging runs this gate even with `--skip-build`. Missing, failed or unavailable clients remain explicit deployment gates; no all-family PASS is inferred from fixture or frontend checks. Human/system identities are non-client administrative families.

Antigravity native hooks resolve the project from documented `workspacePaths` consistent with the process-proven agy client's cwd, or from that client's cwd when workspace paths are absent. The hook's config-directory cwd and shell `PWD` do not select a workspace. Conflicting, ambiguous or unreadable process/project evidence refuses startup before registration; the path must resolve to an existing Codorq workspace. Numeric `invocationNum: 0` remains the only startup-context path. Later invocations retain native conversation continuity and the existing pane owner. Sanitized `antigravity_native_hook` receipts in the capture log (and hook stderr) record owner/project resolution, child stages, exit/timeout and emitted context/proof flags, using hashes for scope and omitting payload, proof tokens and raw child output. A new conversation in the same agy client and pane that the pane's previous conversation recorded registers as a rotation, like a Claude `/clear`: `agent-register` names the pane and keeps the identity only after proving the pane still runs the incumbent session's process. A restarted client is not a rotation. A failed presence stage records a fixed `reason` in its receipt stage (for example `registration_refused_live_identity`, `provider_process_unverified` or `unclassified`), never child text, and the start refusal says a presence failure does not disable Codorq MCP: a connected client keeps using its tools and follows any identity or transport refusal they return. A receipt that emitted context is not an authenticated check-in or installed-client PASS; activation and genuine owner-native invocation 0/1/2 evidence remain separate gates.
## Conversation image capture and read API

`conversation-capture` preserves structured native raster attachments with the redacted source message. It never reads a file solely because an XML/prose path names it. Missing or unsupported sources remain unavailable. `GET /api/conversation` returns sanitized image markers and ordinal attachment descriptors. `GET /api/conversation/attachments/<opaque-id>` requires matching `namespace`, `workspaceId` and `messageId`; only a retained, redaction-verified message in that scope can serve validated raster bytes. Responses use private no-store and nosniff headers. There is no arbitrary filesystem read endpoint. See [storage limits](CONFIGURATION.md#conversation-attachment-storage).

### Identity continuity after a tmux server restart

Keep the existing agent identity and use process-backed proof minting from its actual pane. The native provider conversation ID can differ from the canonical runtime session ID; `session_start.nativeSessionId` records that mapping, and recovery preserves the runtime ID and authorized roles. A native ID is never a credential or a substitute for caller ancestry. Unrecorded session changes still require the existing operator takeover procedure.

For a resumed Codex conversation with a recorded binding on a different pane, `codex-bootstrap` can select its unique existing identity using the current `CODEX_THREAD_ID` and the caller's verified pane. The proof checks the previous tmux server lifetime and any reservation on the destination. Resolve conflicting evidence before retrying.

A retained `dead-pane` session can support recovery after its old lifetime is proven ended. A missing legacy terminal-binding session link can be resolved only from the exact canonical incumbent, source pane, local machine/socket and proven ended lifetime; a concrete mismatched link remains refused, and adoption rechecks before writing the recovered binding. Ignoring a reservation from an earlier server requires a matching recorded machine and socket, a definitely dead recorded process, and timestamps preceding the verified current server start. Current foreign owners and different machines or sockets remain refused. `pane_reservation_unverifiable` means a legacy reservation lacks provenance: preserve it and have the operator establish its origin and ended lifetime. Do not guess an identity, register a duplicate, edit production database rows, or treat a reused numeric pane ID as ownership proof. Installed/native recovery remains a separate validation gate.

Every real fixture command must use `env -u TMUX -u TMUX_PANE tmux -S <explicit-unique-owned-socket>`. `TMUX_TMPDIR` alone does not isolate an inherited `TMUX`. Before cleanup verify the exact socket, server PID and complete session inventory; prefer deleting only the exact owned fixture session, and stop if ownership is uncertain or any foreign session exists. Leave the default and shared tmux servers alone.

### Provider process provenance

Terminal registration and session renewal verify the owning provider executable and reject an explicit native resume/session ID that conflicts with the recorded conversation. A generic Node process, a provider name in another program's arguments, a focused pane, or recycled pane/PID coordinates do not establish ownership. Native and canonical runtime session IDs remain distinct. After `/clear`, a CLI may retain its original resume ID in its process arguments; the runtime retains that observed startup alias only within the same verified PID and process start time. Caller metadata cannot supply this alias, and it cannot authorize a different process lifetime.

An unavailable process inspection refuses unverified binding or renewal; it does not prove death or authorize cleanup. A heartbeat cannot rebind a changed process lifetime. On a positive provider/session mismatch the presence helper stops itself without unregistering or signalling the live client; recover through the supported own-pane proof flow instead of creating a replacement identity.

Registration writes the identity row before the runtime session start verifies this provenance. When that start refuses, an identity row the same registration created (CLI `agent-register`, plain `c` auto-registration or MCP `agent_register`) is retired as `expired` with `exit_reason` `registration-refused`, a final closed state that a heartbeat cannot revive, and the original refusal is returned unchanged. A retry with verified provenance from the same session reclaims that same ID. An existing identity that the registration reclaimed is left exactly as found: its roles, tasks, bindings and session are not changed by the refusal. Retirement holds the same pane-identity lock as registration and session start (the shared advisory lock on PostgreSQL), so a concurrent same-session re-registration or successful start either completes first and keeps the row, or waits: a row registered again since, whose session has a bound process, or that another writer changed is left as found. Other effects of the registration itself, such as stale-roster expiry it performed, are not rolled back.

### Verified capture, lifecycle and availability

Codex compact directives use a bounded checkpoint nudge with the exact contextLifecycleCycleId and contextLifecycleAction; the loaded Codorq skill supplies the complete capture_checkpoint and memory_post_status contract. Verify perAgentCheckpoint written and lifecycle ready before any runtime/operator reset. A composer-budget refusal writes no text or submit key, stays pending with its diagnostic outcome, and retries the same cycle no more than once every 30 seconds. Delivery does not acknowledge a checkpoint or prove a reset. Replaced sessions retire their old cycles; explicit verified native compaction reconciles only the matching cycle and fences old usage before fresh threshold warnings. Source and isolated fixture checks remain separate from installed-client acceptance.

Automatic Codex context relief supports `/compact` only after a written checkpoint acknowledges the exact lifecycle cycle, session and pane. At a verified completed-contribution boundary, automatic Codex workers use compact at `boundaryClearPct`; leads use `leadSoftPct` / `hardPct`, and OpenCode uses `softPct` / `hardPct` for compact. With unfinished contributions or incomplete task visibility, ordinary compact is deferred below `waitingCompactPct` (default 80%, Claude 50%); at or above it compact is requested even below `softPct`, subject to the other guards. The hard-threshold decision path remains separate. Advisory mode never drives a command. Codex `/clear` starts a fresh chat and stays unsupported for automatic execution until guarded identity continuity exists. Fresh policy, calibrated usage and recipient evidence are rechecked before writing. Busy panes, drafts and native dialogs still refuse delivery. A prewrite refusal may retry the same cycle; any attempted write is one-use and awaits explicit native compaction evidence, even when submission is uncertain. Existing manual cycles require explicit disposition; changing policy never reuses their checkpoint acknowledgement. Source support does not establish installed-client acceptance.

Native Claude Stop conversation capture verifies the hook process against the existing live client, stable binding and workspace before storing turns. A resumed native session can retain the original runtime identity when its client session flag and transcript metadata agree; missing or conflicting process evidence refuses capture without registering, rebinding or refreshing a heartbeat. Stop keeps the bounded capture attached until verification completes (default five seconds); timeout remains best effort. Sanitized `conversation_capture` receipts distinguish start, stored, refused and timed-out outcomes using scope hashes and completed-pass counts, without transcript prose, paths or proof tokens. Capture uses the existing workspace without global startup sweeps, mirror refresh or private-state migration. Fixed `lastPhase` codes and `phaseDurationsMs` identify startup, identity, read, store, checkpoint, retention and completion. When `progressKnown` is false, the interrupted pass may already have read or written data: zero counters are not proof of zero work. `completedPasses` and its counts cover only successful child replies; a retry replays from the last stored checkpoint and deduplicates already committed messages. A “Not recording” state means no verified capture reached the view; inspect the lead’s Stop hook and session attribution, then complete a normal lead turn. Installed-hook configuration alone is not evidence that capture ran, and source tests do not establish installed/native acceptance.

Native Antigravity conversation capture reads the camelCase `transcriptPath` that the native hook receives, and only when it is that conversation's own `brain/<conversationId>/.system_generated/logs/transcript.jsonl`. Any other path refuses with `capture_source_session_mismatch`; a payload without the field records `transcript_missing`. Antigravity writes one native step per line, not Claude-shaped entries. The operator row is the `<USER_REQUEST>` text of an explicit `USER_INPUT` step, and the agent row is the `content` of a `PLANNER_RESPONSE`. Metadata blocks, tool calls, thinking, tool output and system steps are never stored, and the same exact-wake no-change filter applies within the conversation. Attribution stays with the process-owned identity that presence recorded for the conversation. Source tests do not establish installed-client acceptance.

Routine Codex wakes recheck the native idle, empty composer immediately before pasting and the intact owned prompt before Enter. A wrapped Working status or current interrupt footer remains busy. Concatenated routine wake text is refused without clearing or submitting it; matching a runtime marker does not grant ownership. Late Enter-only recovery still requires the same binding, session and native process plus unchanged input and current work eligibility.

Terminal availability and heartbeat freshness are separate observations. The binding API reports `availability` and `checkedAt`; the agent roster includes `terminalBinding.availability` and `availabilityCheckedAt`. A `verified` observation requires the same active runtime session, stable pane, live bound process and no competing ownership claim. A stale heartbeat with verified availability appears as “client alive; heartbeat stale” and does not alone expire a reassignment candidate. Dead, replaced, missing or conflicting evidence remains unavailable or unverified; a fresh heartbeat alone grants no availability proof. Normal backend assignment and delivery authorization still apply.

Binding freshness remains ten seconds. The silent keepalive checks bindings aged at least sixty seconds on the default 120-second idle scheduler tick, so stale freshness between ticks is expected. Keepalive refreshes liveness without a model prompt and never consumes a pending wake acknowledgment. It is not genuine agent work or native-hook onboarding evidence.


### Internal lead backlog checkpoints

Runtime-created backlog checkpoints with a nonempty all-lead role requirement remain in the lead lane. This internal exception does not allow ordinary ready QA work or mixed lead/QA requirements to skip the implementation stage; execution and family gates still apply.


### Standalone review routing

`ready` with reviewer-only roles is a stage/role mismatch, even after workflow approval
or release. Use the [standalone read-only review path](../agents/ROLE_GUIDES.md#standalone-read-only-reviews) to route existing work
through the lead-authorized `ready_for_review` handoff; role changes and direct pins
do not bypass planning, release or separation-of-duties gates.

### Task progress evidence

A short gap in task writes means progress is unknown, not confirmed stalled work.
See [evidence freshness and stall warnings](CONFIGURATION.md#task-progress-evidence-and-stall-warnings) for shared queue/watchdog
classification, task-linked pings and the bounded inspection policy. Passive liveness
is not task progress; no automatic interruption or recovery is authorized.

### Dedicated bootstrap guide

- `npm run setup`: serve the built guide on loopback without constructing the runtime database/service.
- `npm run setup:build`: build the guide, a separate setup worker, and `web/setup-dist`; run after normal backend/UI builds.
- Opening the page reads safe recorded-version metadata. Explicit Check is read-only; explicit Install repeats preflight before writes.
- Fixed token/origin-protected routes: `POST /api/setup/preflight` and `/install` accept only `{families:[...]}`; `/status` and `/cancel` accept only an opaque `{runId:...}`. The browser cannot supply paths, commands, SQL or credentials.
- The server retains bounded progress/failure receipts during its lifetime. Reload reconnects to the latest install run. A stopped run does not imply rollback; retry requires live owned-state readback.

A reparented task inherits its workflow from the terminal ancestor in the same workspace and namespace. Intermediate parents are followed with a bounded cycle check, and explicit summary references must agree with that ancestor. Missing, foreign or cyclic ancestry returns no inherited workflow; the child's obsolete standalone state is not reused. Valid reparenting removes only an empty initial delivery/planning row; authored workflow metadata, briefs, starter content and approved or released states remain stored as historical child evidence and do not control inherited reads. Workflow start, approve, release and direct state upserts must address the root explicitly: a parented task is refused before any command writes, rather than returning its ancestor after writing the child. A current workspace lead can update workflow governance on an actively owned task while carrying unchanged metadata from supported workflow commands. This does not authorize changes to the claim owner, evidence, routing, holds or other operational fields, or bypass stage and separation-of-duties checks.

### Pending context-cycle authority

Pending lifecycle cycles keep their original issuance mode, threshold, timestamp and identity when retried. Current policy controls when a directive is requested; it does not rewrite that historical authority. Runtime reset wording and execution require both the issued and current modes to be automatic and the family/action to be allowlisted. Manual or missing issuance authority stays operator-driven after automation is enabled; a later advisory policy also restricts an automatic-issued request. Checkpoint acknowledgement uses the same rule. Disabling a family retains its existing retirement behavior. A fresh issuance requires the supported operator/lead retry or resolution path, rather than silently upgrading an old cycle. This conservative reconciliation does not change composer-size refusal, busy/input protection or critical-pressure boundary selection.


### Bounded Codex checkpoint directives

The runtime first uses the full lifecycle directive. After a proven no-write composer-budget refusal, a short `codorq-compact: @selector` or `codorq-clear: @selector` is available only to a verified Codex session that explicitly loaded and acknowledged the current protocol through `context_directive_protocol`. Read that exact selector/action to obtain the full cycle UUID, issued authority and checkpoint instructions. Public IDs, installed skill files and version labels do not establish a loaded contract. Missing or stale receipts/envelopes, or a still-too-small composer, mean no write. Input, busy-pane, identity, checkpoint-ready and reset-ownership gates still apply; no pane resize or budget increase. See [Context Directive Protocol](../agents/CONTEXT_DIRECTIVE_PROTOCOL.md).

`context_directive_protocol` accepts `workspaceId` and `operation`: `offer` returns the full contract, challenge and `contractDigest`; `ack` requires that exact challenge/digest after reading; `read` requires the exact eight-character `selector` and `action` (`compact` or `clear`). Caller identity fields are forbidden and derived from the verified transport. Reads do not acknowledge lifecycle cycles.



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

Ordinary `npm test`, `npm run test:focused`, the operator-holds lane and `npm run test:pure` participate in one shared host campaign by default. The existing wrapper samples resources, refuses nested campaigns and records verified closure; direct Node commands and descendants that leave its process group are outside its coverage. See [test resource policy](../agents/QA_STRATEGY.md#host-wide-test-campaigns-and-resource-supervision) for limits, CI reserve settings and the separately enabled real-wrapper fixtures. Sampling is not an OS hard memory limit.

### Complete check-in event pages

A check-in retains its complete service-bounded page of up to 100 workspace events before returning or remembering the event cursor. Large pages use the existing file-reference response; read the cached page before explicit continuation or acknowledgement. Compact inbox bodies may still be clipped and require full-detail recovery. The independent message frontier, full-baseline/head semantics and explicit acknowledgement rules are unchanged; a receipt or cached path alone does not mean its contents were read.

### Held claims and independent dispatch

A claim on a task explicitly marked `releaseExecution: hold` keeps its owner and evidence but does not alone reserve that agent against independent eligible work. Dispatch still checks current terminal activity, identity, roles, separation of duties, pauses and release eligibility; a normal active claim or mixed held/running claims remain occupied. The held task stays held. Unfinished held and review work still counts for recoverable work and context retention, so dispatch availability does not authorize clear or a lower-threshold compact.

### Bounded lifecycle instruction retrieval

For bounded composer signals without a cycle UUID (`codorq-compact: context at NN%` or `codorq-compact: checkpoint`, and the corresponding clear signals), use `channel_read` with your workspace and exact own agent topic `workspace/${workspaceId}/agent/${agentId}`. Read the full `context_lifecycle_instruction` message and metadata; require matching recipient, runtime session, binding, action and full cycle UUID. The runtime persists this handoff in channel history before emitting the bounded signal; an internal `messages` session read through `get_context` is a separate store, not channel history. Missing, stale, foreign or ambiguous instructions mean stop and report; never guess a cycle or call lead lifecycle mutators. Use the exact full cycle/action in `capture_checkpoint` and require written/ready. Retrieval does not grant reset authority. Ordinary full directives require no lookup; negotiated `@selector` signals keep their existing protocol.

### Channel socket address errors

Channel server/client operations reject overlong Unix addresses before native I/O with `CODORQ_CHANNEL_SOCKET_ADDRESS_TOO_LONG`: the error reports UTF-8 bytes and the platform ceiling. Use the same shorter explicit path in the runtime and clients; a channel post must never reach a truncated same-prefix endpoint. Default valid paths, Windows named pipes and existing channel authorization remain unchanged. See CONFIGURATION.md for byte limits and platform qualification boundaries.

## Task-first lead routing

Publish new work as executable, prioritized tasks with required roles; the runtime selects and wakes eligible agents. Channels supplement existing task coordination rather than replace task creation or ordinary dispatch. Direct assignment requires a recorded constraint. If pickup fails, inspect and resolve the actual gate or routing refusal, then verify the claim. See [lead routing guidance](../agents/ROLE_GUIDES.md#task-first-routing). This guidance does not change scheduler settings or bypass holds.

### Refreshing a ready Codex compact checkpoint

A fresh structured `capture_checkpoint` naming the same own automatic Codex compact cycle and action can refresh its `ready` checkpoint proof before any command claim. The runtime binds the exact newly written record; this does not acknowledge a different cycle or retry a delivered or uncertain command. An unrelated continuity write carries no reset authority. If its receipt reports `checkpoint_refresh_required`, or own `workspace_my_work` / `agent_checkpoint_get` continuation includes `checkpointRefreshRequired`, write a fresh own checkpoint with that exact cycle/action and require `written` / `ready`. Missing, foreign, replaced, expired or completed authority still refuses. Current policy, session/binding, usage freshness, threshold, busy/input and native permission gates remain independent; a ready receipt never proves compact occurred.
