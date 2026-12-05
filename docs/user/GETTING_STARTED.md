# Codorq Getting Started

Managed fresh and resumed agent launches preserve the launcher process's explicit nonsecret `CODORQ_PG_SSL` setting without loading shell rc files. Configure the supported launcher/service environment or operator launch profile first; existing clients need an authorized same-conversation relaunch and normal identity check-in, not a new registration or only a tmux environment update. See [agent launch TLS settings](CONFIGURATION.md#agent-launch-tls-settings).

Before starting, approving or releasing a summary workflow over MCP, bind the current workspace lead's transport through the supported identity flow. Naming the lead in `actorAgentId` or setting `actor: "human"` does not authenticate a caller. Workflow-only updates retain existing protected metadata, including overrides authorized by a prior lead; actual override changes still use the guarded task update path.

<!-- unexpected-agent-loss -->
If a previously registered terminal participant becomes unavailable unexpectedly, inspect unexpectedAgentLoss in the lead check-in or workspace_idle_report. It names the exact availability refusal, guarded recovery result, lead owner and next review deadline even when the task queue is empty. Do not register a replacement or send Enter based on the incident: use the existing identity recovery flow and its proof requirements. Reading the notice does not resolve it.

When creating active-release work, name `releaseId` and verify the returned membership root, release and execution gate. A child inherits its parent: a conflicting declaration returns `scope_mismatch`. New work starts only as draft or ready; returning from blocked to ready also rechecks scope intent. A child that inherits Backlog or future scope, or a root placed in a non-active release, needs matching `metadata.releaseIntent: {releaseId, reason}` to become ready while a release is active; an undeclared standalone root may simply stay in Backlog and be moved later. The assertion never moves tasks or grants execution, and a release move updates it. After QA, inspect the lead integration queue for the accepted SHA, owner and next gate. Integration stays serial while development/review/QA can continue under their own gates.

For a multi-task goal, the lead maintains a summary container and routes scoped executable
children to agents. Create those children with parent links from the start; releasing the
summary workflow does not make the summary a worker assignment. See
[Summary containers and executable children](../agents/MULTI_AGENT_PLAN_EXECUTION.md#summary-containers-and-executable-children).
## Manual capture-to-reuse memory loop

The opt-in `memory_loop` protocol separates capture, independent review, strict apply/index, scoped lexical/vector/hybrid retrieval and explicit task use; see [the action contract and unexecuted product-corpus recipe](../memory/MEMORY_LOOP.md) for role, configuration, failure and real-provider acceptance gates.


For diagnostic collection, create implementation work in `ready` with a dev or specialist role, then follow independent review and QA. A QA-only assignment in `ready` is refused. To verify an existing candidate, use its reviewed `ready_for_qa` task; do not create fake implementation/review transitions or change role metadata to skip stages.

Independent review and QA remain the automatic default. A verified operator or the active workspace lead may deliberately authorize one named agent for the current queued stage and exact candidate, using `metadata.routing.sodException`. Routine assignment does not authorize a conflict. Agents execute a valid recorded exception without re-deciding that authorization; claims still enforce identity, role, capability, holds, state and evidence. The runtime labels the result as using an exception, not independent verification. See [the tool contract](TOOLS_REFERENCE.md#explicit-task-stage-sod-exception).

For manual Codorq Codex panes, use `codex --no-daemon`, including the first (`codex --no-daemon resume <conversation-id>` on resume). The shared Codorq runtime is separate. Verify the actual tool-shell ancestry even with this flag: an explicit local launch or an existing-thread resume can still yield a detached executor. A hook-registered identity with `unbound_caller` needs serving in-pane proof/adopt, never a second registration. A helper pane miss is not a mint refusal; follow [the exact own-pane recovery procedure](TOOLS_REFERENCE.md#codex-hook-registration-versus-mcp-binding), including scoped native escalation for denied ancestry.

Workspace evidence metrics distinguish an active status claim from observed execution. The UI shares the runtime freshness classifier and workspace evidence window (90 seconds by default); review and QA use the claim's current-stage transition, so an earlier-stage ping does not prove current work. No execution record is unobserved. Progress counts non-cancelled, non-summary executable leaves; `done` is recorded completion, `tested` awaits integration, and delivery-proven counts require a complete accepted-candidate-bound recorded receipt. Every snapshot shows its observation time. Historical statuses are never rewritten by metrics. Seven-day cycle and first-pass samples use status-transition event time and current scope membership, excluding missing lifecycle origins; context pressure is not consumption and token consumption, cost and utilization remain unavailable.

A genuine current-round QA PASS can move Git work to `tested` even when the historical implementer is paused or its family is disabled in the workspace. Completion preserves source, reviewer and QA attribution. An explicit eligible delivery assignee or assignment clear takes precedence; otherwise an eligible live integration owner or implementer receives delivery work. If neither is eligible, delivery remains unassigned for lead routing. Disabled families still receive no new claims or automated wakes.

Repeated sweeps route each blocking finding generation once. An eligible implementer keeps an active correction claim; an exact-commit correction handoff stays available for independent review. New or reopened blockers and candidate changes require fresh correction routing. Open blocking findings still prevent QA advancement and completion, and reviewer/QA separation of duties and workspace holds still apply.

Replacement identities inherit review/QA conflicts from explicit runtime recovery records, including multiple hops. Pane reuse, duplicate cleanup, labels and legacy JSON hints do not establish lineage. An authorized explicit rotate with a verified successor records continuity; ambiguous legacy records require operator verification before recording recovery. Finding verification remains independent during correction; implementers may append correction evidence without resolving findings. Result authors must be active; transport-dead authors first recover their transport. Keep original source actors in evidence. Missing, cross-workspace or cyclic lineage fails closed; rotation never grants lead authority.

Context lifecycle: A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred below the configurable waiting-task compact threshold (`waitingCompactPct`, default 80%, Claude 50%); at or above it, compact is requested even below `softPct`, subject to the other policy gates. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset.

Client automatic compaction: Codorq can checkpoint before a compact only when its thresholds are reached before the client compacts on its own. Keep the client's automatic compaction on only as a fallback whose trigger lies above every Codorq threshold, converted to tokens against the window the runtime resolved for the model; otherwise turn it off. A client compact in the middle of a turn with no `codorq-compact:` directive before it means the client trigger is too low. See [Client automatic compaction](CONFIGURATION.md#client-automatic-compaction) for the settings of each client.

This guide gets one human operator and multiple agents running against the same shared Codorq runtime.

When starting Codex manually inside an existing tmux pane, first recover that pane's registered identity even if `TMUX_PANE` and `CODORQ_*` are absent. The [read-only startup probe](TOOLS_REFERENCE.md#session_start) uses process ancestry. Managed launches supply identity before exec. An occupied pane rejects a second live identity until its owner is explicitly retired.
For notify-based Codex startup, the first registration uses the selected model from the session rollout and the process-owned pane. Once live panes are listed, a restored `TMUX_PANE` is replaced by the ancestry-owned pane whether it names another live pane or its old id disappeared after renumbering. Recognized Sol effort labels are normalized before capability routing.

For model changes after startup, see [Codex model observation](CONFIGURATION.md#codex-model-observation).

To make a first durable task handoff, start with [Quick Start](QUICK_START.md) or the [standalone offline interactive guide](QUICK_START.html). This document provides the expanded topology, recovery, and reference details.

Before changing a live model, role, workspace path, pane, session, runtime, or approval state,
use the canonical [Operator Lifecycle And Recovery](USER_MANUAL.md#operator-lifecycle-and-recovery)
table. It distinguishes when `c`, `agent_update`, rebind, restart, or no action is required.


Automated worker wakes require currently executable owned or claimable work. The runtime rechecks the semantic task queue before terminal delivery; role broadcasts require owned work, and a completed handoff wakes its actor only for another executable task. Empty or human-waiting queues remain silent, with `no_executable_worker_work` recorded for a refused delivery. Heartbeats maintain liveness without starting a turn. Direct agent/operator instructions, lead coordination, and checkpoint recovery use separate delivery paths. An explicitly addressed direct-channel follow-up to an agent that owns an active task (`in_progress`, `review_in_progress`, `qa_in_progress`) can wake that same live idle owner without changing its claim, or wait while its pane is busy and be delivered once when it is idle; the wait is cancelled when the agent's session or binding changes, the task ends or moves to another owner, or the agent checks in. The wake never acknowledges the message: it stays in the check-in inbox until the recipient acknowledges the page it read. Watchdog recovery requires a currently owned active task that is not waiting for a human decision.

Lead attention posted while the lead is working remains pending for terminal delivery. Routine lead wakes use one durable slot per exact runtime session across MCP requests, channel attention, scheduler retries and restarts. Busy ticks coalesce the latest state instead of queuing prompts; unread tasks and completion milestones remain durable. A verified `workspace_my_work` check-in acknowledges a submitted routine wake. Newer genuine bound work in the same current lead session can instead mark an older pending or reserved slot `superseded`, rotating its delivery token while retaining the latest attention and normal cooldown. Supersession does not acknowledge unread message bodies; read the addressed channels at a safe boundary. Session heartbeats, scheduler keepalive, inbox hints, timeouts and arbitrary actor IDs cannot supersede a slot. Newer delivery generations and busy panes, partial input, operator drafts and native decisions remain protected. Routine delivery keeps the configured cooldown, normally at least 120 seconds. Unacknowledged lead completions and addressed notices remain eligible for a reminder after cooldown even when the work queue is unchanged. Explicit operator directives and context recovery retain their existing authority and safeguards. Recent bound non-lifecycle MCP calls and actual pane/turn activity defer injection; operator input and workspace pause still prevent delivery. The idle report exposes a bounded diagnostic of the exact current lead-session cadence slot; scope, session or read uncertainty is shown as unknown, and the snapshot is not evidence of terminal delivery, acknowledgement or crash-safe capture.

During long work, inspect `task_activity_ping.channelAttention.readRequired` at the next safe boundary and before another long tool group. Read and drain `workspace_my_work.inbox` and use `channel_read` for full instructions; `channelAttention` is only a sample. Checkpoint source preparation before following a genuinely higher-priority authorized instruction. Running admitted tests or process groups must honor their stop/completion/closure contract before switching. Priority grants no execution permission, identity replacement, busy-pane input, modal bypass or draft overwrite. The hint is bounded, read-only and may repeat: it neither marks messages read nor advances cursors or consumes wake slots. The ordinary heartbeat retains its existing activity semantics.

Before routine terminal delivery, pending-slot persistence precedes renewed recipient, claim, hold, process and composer checks. A proven refusal before any paste or key attempt returns only its own token to attention; an uncertain terminal write stays pending unless a verified recipient check-in acknowledges it or newer genuine current-session work supersedes its generation. After the final awaited hold read, routine delivery evaluates the caller claim together with the current pending token and state before synchronous native process/composer inspection and write. Protected approval delivery retains its caller-claim-before-hold ordering.

## Core Capabilities & Truth Alignment

An intentional exit appears as **closed** in the Agents history. **End unknown** means no reason was recorded; it does not prove an intentional exit. Cockpit health asks for recovery only when outstanding work or lead ownership needs it. Close an inactive unknown record with **Close record**; history remains available for a verified resume.

Before setting up Codorq, please review what works today versus planned capabilities:

1. **What Codorq is today**: A local runtime that coordinates the coding agent CLIs you already use (Codex, Claude Code, and Antigravity; OpenCode is experimental) and a human operator through one control plane. A workspace lead plans the work, agents take tasks by role and hand them on, and a different agent reviews and verifies each change. It manages workspace state, task flow, review findings, QA evidence, channel attention, memory, and terminal visibility.
2. **Setup Requirements**: Node.js and Postgres are required for every Codorq runtime. Each agent CLI keeps its own provider account and needs that provider's network access; a local runtime does not make any model work offline. SQLite is only for isolated testing and historical import. **Work → Plans → Preflight** checks agent binaries, MCP, auth, and skills, but does not install OS prerequisites. Read PASS/WARN/FAIL and Windows/WSL boundaries in the [Quick Start](QUICK_START.md).
3. **Operator Workflow**: Coordinate work from the browser cockpit. Inspect attention and workspace state, route tasks (Implementation -> Review -> QA), rely on structured findings/QA results for evidence, and keep channel messages as attention transport rather than the source of truth.
4. **Terminal Model & Capability Matrix**:
   - *No-terminal/Core MCP Mode*: Core MCP runtime only. Tasks, memory, channels, review, and QA remain available. No pane control, prompt injection, or title repair. tmux is **not** mandatory for core MCP operations.
   - *Terminal without tmux*: Core runtime plus tab-title sync when running in WezTerm/Ghostty with `WEZTERM_PANE`. No prompt injection or pane bindings.
   - *tmux mode (no WezTerm)*: Pane layout, binding, attach/detach, pane titles, and pane-level prompt delivery.
   - *tmux with WezTerm*: Full cockpit launch/focus/title UX.
5. **Memory Story & Release Caveats**: Codorq provides explicit memory tools (`save_lesson`, `memory_upsert`), capture/checkpoint paths, and searchable context. Stored memory is separate from an agent's context window; see [Memory is not the context window](MEMORY_STATUS.md#memory-is-not-the-context-window).
   - *Semantic Search*: Optional, off by default, and requires provider configuration plus backfill.
   - *Distillation & Conflict Gates*: Distillation is reviewable and remains opt-in/planned, not automatic. Conflict gates, auto-apply, and automatic contradiction resolution are planned roadmap capabilities and are not currently active.
6. **First Scenario**: Register separate lead, developer, reviewer, and QA identities (one agent family is enough), let the lead release a task, and follow it through implementation, independent review, and QA to `tested`, using memory and checkpoints for continuity. The [Quick Start](QUICK_START.md) walks through it.
7. **Known UX Limits**: Browser confirm boxes, raw launch commands, and overview memory text are being tightened to match strict release constraints.

The [Architecture Entry Point](../architecture/ARCHITECTURE.md) indexes the subsystem guides. Read [Architecture and Runtime Design](../../ARCHITECTURE_AND_RUNTIME_DESIGN.md) for a high-level description of runtime layers, data, and workflows.


## Prerequisites

Use:
- Node.js `22.x`
- npm `10.x`
- **Postgres 16+**: production runtime engine of record (SQLite is for tests only).

Codorq pins the runtime Node major in `.nvmrc`. `npm run up`, `npm run test`,
`npm run typecheck`, `npm run build`, and `npm run build:all` run a preflight
guard before touching the runtime or native dependencies. If a command reports a
Node/ABI mismatch, switch the shell to Node 22 and reinstall dependencies rather
than rebuilding `better-sqlite3` under another Node major.

Build once:

```bash
cd /path/to/codorq
npm ci
npm run build:all
```

## Recommended Topology

All-in-one `up` shutdown on `SIGINT`/`SIGTERM` awaits owned listeners (including `coreHttp`, MCP, Web/SSE, and channel), admitted work across primary and derived service contexts, and primary storage cleanup (`db.close()`). Repeated signals join the same cleanup; they do not force an exit.

Use one shared Codorq runtime for everyone.

Processes:
- **Postgres Database**: shared multi-agent state
- MCP HTTP server
- web UI
- local channel server

Fastest production-ready option:

```bash
export CODORQ_PG_URL="postgres://<pg-user>:<pg-password>@localhost:5432/codorq"
export CODORQ_PG_SSL=false # trusted local/loopback Postgres without TLS only; keep CODORQ_PG_SSL=true elsewhere
npm run up
```

Codorq does not read `.env` or `codorq.env.local` files automatically; export these variables in your shell (or `source` your own file first) before running `postgres:init`, `up`, and any subsequent workspace CLI commands (including in a second shell). If your self-managed local Postgres (Homebrew, apt, or the Windows installer) has no TLS certificate configured by default, set `CODORQ_PG_SSL=false` for it (trusted local/loopback only) — otherwise keep `CODORQ_PG_SSL=true` (verified TLS) for TLS-enabled local or managed Postgres. Codorq's own default stays `CODORQ_PG_SSL=true` for managed or hosted Postgres, and connecting to a local non-TLS install without this flag fails with `"The server does not support SSL connections"`.

`npm run up` starts the already-built runtime (`node dist/index.js up`). It does not rebuild backend or frontend assets. After code or UI changes, run `npm run build:all` before restarting.

To pin the same local endpoints explicitly:

```bash
npm run up -- --host 127.0.0.1 --mcp-port 8787 --web-port 4173
```

Keep `--host` on loopback: Codorq supports localhost use only, and
reverse-proxy, public-network, shared-team and multi-user deployments are
unsupported. The MCP HTTP server and operator cockpit include no authentication
or authorization and no permissive CORS layer; both do apply narrow Origin and
request-shape checks, which bound what a web page can do but identify no caller
and are not authentication. Codorq refuses a non-loopback bind unless you
pass `--allow-remote-without-authentication`; this is an explicit unsafe
acknowledgement, not a security feature. SSH port forwarding is fine only
because the browser and service both stay loopback-local.

That gives you:
- `http://127.0.0.1:8787/mcp`
- `http://127.0.0.1:8787/health`
- `http://127.0.0.1:4173/app`
- `${CODORQ_DIR:-$HOME/.codorq}/codorq-channel.sock`

If restart fails with `Error: channel socket in use`, the
previous shared runtime is still running or the socket file was left behind.
Prefer stopping the live runtime process over deleting the socket:

```bash
pgrep -fl 'node .*dist/index.js up|npm.*run up'
kill <node-dist-index-up-pid> <npm-run-up-pid>
npm run up
```

Delete the resolved socket only after `lsof -nU <socket-path>` shows no live
owner.

For side-by-side runtimes, isolate both ports and `CODORQ_DIR`, or export the same explicit socket for hook helpers and CLI channel debugging. A `/tmp` socket is still supported as an explicit override, with a startup warning:

```bash
CODORQ_CHANNEL_SOCKET=/tmp/codorq-dev.sock npm run up -- --mcp-port 8788 --web-port 4174 --socket /tmp/codorq-dev.sock
```

On Windows, use WSL 2 for full operator sessions because tmux and the Unix socket must be in the same Linux environment. Native Windows can run core runtime/channel checks with a named pipe:

```powershell
$env:CODORQ_CHANNEL_SOCKET='\\.\pipe\codorq'
npm run up -- --socket '\\.\pipe\codorq'
```

## MCP Client Setup

Codorq can prepare one agent family at a time for a local user account:

```bash
npm run dev -- agent-setup --agent codex
npm run dev -- agent-setup --agent claude
npm run dev -- agent-setup --agent antigravity
```

This command:
- wires hooks for that family
- syncs Codorq skills into the user-level skill directory
- ensures the family MCP config points to `codorq`
- syncs stronger family guidance where that client uses one
- removes the old `memorybridge` MCP entry when present

Treat this as a one-time setup action per user, per machine, per active agent family.
It is not part of the normal daily operator loop.

To verify your environment (Node.js, npm, tmux, Postgres) and your MCP configuration after setup, run the diagnostics command:

```bash
npm run dev -- diagnostics
```

This will run a preflight check across all supported families and output a markdown report. A successful preflight will show `pass` for the `system` family (node, npm, tmux found) and `pass` for your configured agent family (e.g. `claude`), confirming that the binary is in PATH, the MCP config points to Codorq, and the agent's MCP list command successfully executed.

If a check fails (e.g. `claude binary not found in PATH` or `Missing ~/.mcp.json`), it means the agent CLI is missing or its configuration file wasn't created. Run `npm run dev -- agent-setup --agent claude` again to fix the configuration, or install the agent CLI if missing.

Use `--dry-run` first if you want to preview changes:

```bash
npm run dev -- agent-setup --agent antigravity --dry-run
```

If you later want to remove Codorq from one family on that machine:

```bash
npm run dev -- agent-teardown --agent antigravity
```

### Claude Code

In Claude Code 2.1.334, select an eligible 1M model and make sure Claude Code
can write its settings before running `/autocompact auto all` at the Claude
prompt. A success confirmation reports the current token target and confirms
that **Auto** was applied to the eligible 1M models. If you see
`Autocompact unchanged · /autocompact to set a size`, the command updated no
models. Use `/autocompact` for the current model, or switch to an eligible 1M
model, check that settings are writable, and retry.

For sessions managed by Codorq, we recommend **Auto-compact** on
as a fallback and **Idle compaction** off in `/config`, so Codorq can checkpoint
and choose whether to clear or compact when work pauses.
[Set the matching Codorq thresholds](CONFIGURATION.md#tune-codorq-for-claude-code-autocompact).

`~/.mcp.json`

```json
{
  "mcpServers": {
    "codorq": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

Claude Code treats a server from a `.mcp.json` file as a project server that needs your approval.
After `agent-setup`, `claude mcp list` shows `codorq` as
``⏸ Pending approval (run `claude` to approve)`` until an approval is recorded.

- **Interactive start:** start `claude` in the project directory. It asks
  **New MCP server found in this project: codorq**; choose **Use this MCP server**. Claude Code
  records the approval in that project's `.claude/settings.local.json` (`enabledMcpjsonServers`),
  so it asks again in a different project directory.
- **Check:** run `claude mcp list` in the same directory. `codorq` is no longer shown as pending;
  an approved server is health-checked.
- **Unattended start** (`claude -p`): it does not ask. To make it independent of client defaults,
  record the approval in advance with `"enabledMcpjsonServers": ["codorq"]` in
  `~/.claude/settings.json`, or pass `--mcp-config ~/.mcp.json`.

Claude Code 2.1.334 was checked for this behaviour; later versions may change the wording.

The Claude SessionStart hook preserves the same payload for presence registration and its startup
summary. When it prints `Identity Proof`, pass that value as `identityProof` on the first
`workspace_my_work(workspaceId, agentId, ...)` call. The call binds the interactive transport
before returning a queue; without a valid proof an unbound check-in fails instead of appearing
successful. A reconnected transport must use `identity_adopt` with a valid proof. If the hook
printed none, run `identity-proof-mint` from inside the bound pane, with the same runtime
`sessionId` and actual resolved live `$TMUX_PANE`, then adopt its single-use proof. The mint
verifies caller process ancestry; matching public IDs alone never authorize replacement of the
old transport. Literal `${TMUX_PANE}`, mismatched sessions and dead panes fail closed with
proof or operator-takeover guidance.

After transport loss, a `transport_dead` binding is recoverable with an in-pane proof only for
the same recorded session in the same stable pane. Adopt the proof, then run `workspace_my_work`;
adoption restores the terminal binding as well as the session. A `replaced` binding or a pane
move is not covered. When an agent's tool shell runs outside tmux, execute the mint command
yourself in the actual agent pane. See [identity adoption](TOOLS_REFERENCE.md#identity_adopt).

For Codex startup, resume or `/new` in a bound pane, run the verified serving `codex-bootstrap` CLI and pass its returned `nextCall.arguments` to the first `workspace_my_work`. For a stale project CLI or sandbox-denied ancestry inspection, follow [Recovery CLI discovery and ancestry refusals](TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals); it also covers refreshing installed skills. For a genuinely fresh process-owned pane, that bootstrap returns `mode: "fresh"` and an `agent_register` next call with the current thread and requested `--roles`; require a verified `boundPane` before checking in. Known conversation identities remain recovery cases.

### Codex

`~/.codex/config.toml`

```toml
[mcp_servers.codorq]
url = "http://127.0.0.1:8787/mcp"
```

### Antigravity

`~/.gemini/config/mcp_config.json`

```json
{
  "mcpServers": {
    "codorq": {
      "serverURL": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

Antigravity is the active Google-family execution path for Codorq. The CLI binary is `agy`, while the client still stores MCP configuration under `~/.gemini/config/mcp_config.json` and Codorq skill templates under `~/.gemini/antigravity/skills`. Do not configure a separate `gemini` family for normal Codorq launch or preflight flows.

### Optional MCP tool profiles

Keep the default `/mcp` endpoint for normal work and first-time agent registration. It uses the `legacy-full` profile. A smaller profile reduces the number of tool descriptions and input schemas the client receives. The context savings depend on how the client handles those definitions.

To try the experimental `core` profile with an existing agent on a narrow workflow, point that client's Codorq MCP server at `http://127.0.0.1:8787/mcp?profile=core`, using your runtime's host and port. `core` omits tools such as `agent_register`, `search_memory`, and `task_create`. An omitted tool is unavailable for that session. You can check the profile and tool list with `codorq_capabilities` in the experimental session. See the [tool reference](TOOLS_REFERENCE.md#codorq_capabilities).

The profile is fixed when the MCP session opens. To use the full tool set, set the Codorq server URL back to `http://127.0.0.1:8787/mcp` and open a fresh MCP session. If the client keeps its existing MCP session, start a new client process with the full endpoint. The Codorq runtime can serve both profiles at the same time, so you can also keep a separate client on the full endpoint.

## Skills

Canonical skills live under `templates/skills/` (deploy templates, intentionally outside `skills/` so Claude Code does not auto-discover them when working inside this repo). User-level clients need them installed in their own user skill directories (`~/.claude/skills/`, `~/.codex/skills/`, `~/.gemini/antigravity/skills/` for Antigravity).

Sync them manually for one or more families:

```bash
npm run dev -- skills-sync --agents codex,claude,antigravity
```

Recommended skill composition per agent:
- `codorq-mcp`
- one family skill:
  - `codorq-codex`
  - `codorq-claude`
  - `codorq-antigravity`
- one role skill:
  - `codorq-lead` only when you are explicitly acting as lead
  - `codorq-worker` for `dev` / `maintenance_dev` / `docs_dev` / `backend_dev` / `frontend_dev`
  - `codorq-reviewer` for `reviewer`
  - `codorq-qa` for `qa`

For plain `c` check-ins on non-lead sessions, do NOT load `codorq-lead`.

## OpenCode

OpenCode is an optional family. The supported interactive path is the native OpenCode TUI plus Codorq MCP. It is not required for Codex, Claude, or Antigravity.

Recommended first path:

```bash
ollama pull qwen3-coder:30b-a3b
ollama launch opencode --model qwen3-coder:30b-a3b
```

For Codorq launch planning, use `family=opencode` and a provider-qualified model such as `ollama/qwen3-coder:30b-a3b`. Prefer a 30B/32B-class Qwen3-Coder model when hardware allows; use smaller Qwen3-Coder variants only for smoke on constrained machines. If you need to configure without launching, use:

```bash
ollama launch opencode --config
```

Codorq terminal launch surfaces start the native OpenCode TUI by default (`openCodeMode` omitted or `native-tui`). You start the TUI, and the agent registers, checks in, and progresses tasks through the Codorq MCP server configured for OpenCode. Once the identity is registered with its tmux pane, Codorq delivers automated wakes and lead pushes into the TUI whenever its screen is idle. A native-TUI identity without a live pane binding is attention-only: Codorq refuses wakes and pushes to it (`opencode_native_tui_attention_only`) and relies on channel attention plus your explicit `c` / `start codorq` check-ins.

An experimental linear adapter is available by setting a roster entry's `openCodeMode` to `linear`. It runs `opencode serve` on loopback and sends each pasted prompt or automated wake through `opencode run --attach --session`, keeping tmux output linear and reusing the exact OpenCode session after restarts, with deadline-bounded turns and wake coalescing. Adapter state lives under `${CODORQ_DIR:-~/.codorq}/opencode-adapter/` and never stores provider tokens or the OpenCode server password. The adapter is optional legacy capability for bounded automated runs, not a release requirement.

OpenCode does not currently expose calibrated context-window usage, so automatic compact and clear are unsupported for OpenCode in either mode. The linear adapter records this as `contextManagementStatus: "unmanaged"`; the native TUI records no context telemetry.

## Concise Output (Optional)

Each client controls the length of its output differently, and none of these settings is required. There are three separate knobs, and they do different things:

- **Response verbosity** changes how much the model writes.
- **Display** changes how much of the turn (tool calls, thoughts) the client shows you. The model does the same work.
- **Reasoning effort** changes how hard the model thinks. It is not a verbosity setting. Keep it where the task needs it; none of the recommendations below lowers it.

None of these settings preserves anything by itself. Codorq keeps only what agents record in task metadata, findings and QA results, so agents must write decisions, commands with their results, and validation receipts there before relying on concise output. Hidden or omitted text is not automatically preserved as Codorq task evidence.

| Client (version checked) | Recommended setting | What it changes | Limits |
|---|---|---|---|
| Antigravity CLI `agy` 1.3.3 | `/config` → **Verbosity** → `low` | Display: tool calls, commands and thoughts in the conversation view (`high` shows all; `medium`, the default, groups them into summaries). | Does not change what the model writes or its effort (`--effort` is separate). |
| Codex CLI 0.162.1 | `model_verbosity = "low"` in `~/.codex/config.toml`; optionally `model_reasoning_summary = "concise"` or `"none"` and `hide_agent_reasoning = true` | `model_verbosity`: response verbosity. The reasoning keys: display of reasoning summaries. | The bundled GPT-6 catalog already defaults to `low`; a model without verbosity support ignores the key with a warning. `model_reasoning_effort` is separate. |
| Claude Code 2.1.296 | `/config` → **Output style** → `Concise` (or `"outputStyle": "Concise"` in settings) | Response verbosity: a built-in style that leads with the result and skips narration. Coding instructions are kept, and full detail is still given on request. | The **Verbose output** toggle in `/config` and `--verbose` only change the transcript display. `effortLevel` / `--effort` is separate. See [Claude CLI Terminal Verbosity](CLAUDE_CLI_VERBOSITY.md). |
| OpenCode 1.18.18 | OpenAI models: `"textVerbosity": "low"` under `provider.<id>.models.<model>.options` in `opencode.json`. TUI: `/thinking` and **Hide tool details** in the command palette. | `textVerbosity`: response verbosity (OpenAI provider only; OpenCode already sends `low` for GPT-5.x models other than Codex and `-chat` variants, outside Azure). The TUI toggles: display only. | There is no response verbosity option for other providers, including the recommended Ollama Qwen3-Coder path. Ask for concise replies in the prompt or instructions instead. `reasoningEffort` is separate. |

These settings live in your own client configuration. Codorq does not write them, so change them only where you want shorter output.

## First Workspace

A workspace is the main operational scope.
It can point to:
- one repo root
- one subdirectory
- multiple related paths across repos

Examples:
- one repo: UI only
- one subfolder: `services/auth`
- multi-path delivery: UI + BFF + infra + Keycloak config

Create a workspace via MCP or UI.
Recommended minimum fields:
- stable workspace id
- title
- `paths[]`
- `primaryPath`

## First Agent Registration

Register agents into the workspace with their family and roles.
Examples of roles:
- `lead`
- `dev`
- `maintenance_dev`
- `docs_dev`
- `backend_dev`
- `frontend_dev`
- `reviewer`
- `qa`

The first active participant may become provisional lead if the workspace has no lead yet.
A human can override this in the UI.

## Supported launch shapes

Codorq binds an identity to the agent CLI process that owns a tmux pane. For Claude Code the supported shape is the interactive client started directly in its own pane, for example `CODORQ_AGENT_ROLES=reviewer claude`, as in the [Quick Start](QUICK_START.md). One pane holds one identity: start each additional agent in a new pane instead of relaunching it in a pane that already has one. Print mode (`claude -p`), a wrapper script that keeps a shell as the pane's process, and reusing an occupied pane are not supported launch shapes. The SessionStart hook needs `ps` on the machine to verify the client process.

These refusals mean:

- `provider_process_unverified` at session start: the hook could not prove that the pane's process is the agent CLI. The text in parentheses names the cause, such as `ps_unavailable`, `ps_timeout`, `unrecognised_executable:<name>` or `native_session_mismatch`. Install `ps` or start the client directly in a fresh pane. Do not register a second identity to work around it.
- `shell_pane_no_agent` on a claim: the bound pane's current command is a shell, so Codorq treats the client as exited. Start the client directly in the pane rather than through a wrapper script.
- `hook_session_mismatch` from `identity-proof-mint`: the identity is recorded for a different client session or process. Return to the pane and session that registered it; a relaunch in a used pane needs the operator takeover path.

## Launch a workspace with bound terminals

Codorq can spawn a tmux session per workspace with one pane per agent. tmux is the control layer: sessions, panes, pane titles, attach/detach, stable pane bindings, and prompt delivery into panes. A terminal emulator is only the host surface that displays tmux. WezTerm is the current optional host integration because it has a CLI for opening/focusing windows and setting tab titles, but Codorq can also run in tmux-only mode from another terminal emulator.

Capability levels:
- no tmux, including plain terminal or Ghostty-style terminals: Codorq core runtime only, with MCP work, tasks, memory, channels, review, and QA still available, but no pane focus, prompt injection, relaunch, or title repair
- plain WezTerm without tmux: core runtime plus scoped WezTerm tab-title sync when `WEZTERM_PANE` is available; tmux-only prompt injection and pane bindings remain unavailable
- tmux without WezTerm: pane layout, pane titles, bindings, attach/detach, and pane-level prompt delivery; host-window focus and GUI title management are unavailable
- tmux with WezTerm: current cockpit UX, including host-window launch/focus and workspace tab labels; native title bars and Window menus require the opt-in formatter below

For the release support matrix across tmux, WezTerm, plain/Ghostty-style terminals, Codex, Claude, and Antigravity, see [Terminal Control Plane](../architecture/TERMINAL_CONTROL_PLANE.md#release-support-matrix).

Agent capability routing uses a 1-5 effective tier. The effective tier is not only the model name. Codorq combines model tier, agent harness tier, effort/compute setting when known, and role fit. Safety and permission posture stay separate from capability: dangerous operations still require human approval even for top-tier agents.

Lowering `complexity` on P0 or `security` tasks, or removing their last P0/security marker, requires a verified workspace lead/operator MCP session or the local operator UI. Claimed `actorAgentId`, `agent: "human"`, pins and unverified CLI writes grant no authority. Ordinary edits remain available; authorized reductions are recorded in task events.

Terminal control is optional. Without tmux, or when terminal control is disabled for a workspace, Codorq still works as an MCP-backed collaboration runtime: workspaces, tasks, memory, channels, review, QA, and lead routing continue normally. UI actions that require a pane binding, such as focus, relaunch, prompt injection, and pane-title repair, should be unavailable rather than treated as core runtime failures.

Automated tmux wakes are guarded against in-progress operator typing. Before a
runtime wake injects into a pane, Codorq checks the visible prompt; if you have
unsent text there, the wake is deferred and recorded as `user_input_present`
instead of being pasted into your input. Built-in agent suggestion placeholders
such as `Implement {feature}` or `Run /review on my current changes` do not block
wakes, and the scheduler re-checks the prompt shortly before injection so newly
typed custom text still wins. A CLI that loses focus can draw an unsent draft as
dim as a suggestion, so dim text counts as a suggestion only when it is one of
the known hints; any other text, however it is styled and wherever the cursor
is, is your draft and the wake waits. The deferred wake is retried once the
prompt is empty.

### Start tmux mode for an existing workspace

If a workspace was first used from ordinary terminals, you can move it into tmux later. The important rule is to start the first lead pane from the workspace project directory, then let each agent register and bind its own live tmux pane.

1. Start the Codorq runtime as usual and open the web UI.
2. In the project directory for the workspace, create or attach a workspace-specific tmux session:

```bash
cd /path/to/workspace/project
tmux new -A -s codorq-<workspace-slug> -c "$PWD"
```

Use the Codorq workspace id or a short project slug in the tmux session name, for example
`codorq-api-service` or `codorq-web-app`. Use plain `codorq` only if you run one
default workspace in that tmux session. Reusing the same tmux session name for multiple
workspaces can mix pane bindings and make manual dispatch unsafe.

3. Start the lead agent CLI in that tmux pane and give it:

```text
start codorq
```

For a coworker handoff or a manually created tmux session, the lead can own the whole roster bind:

```text
Start Codorq for this workspace from the current working directory. Register/rebind yourself as lead, then inspect all tmux panes in this session and send each agent a rebind prompt. Verify pane titles and workspace_my_work for every agent.
```

If the lead or any other agent does not already know how to bind itself, use the explicit recovery prompt in that pane:

```text
Use your Codorq family skill to verify the current workspace and recover this pane's identity. After successful binding, run workspace_my_work and claim eligible readyForMyRoles work. Report any identity refusal and the current assignment.
```

4. After the lead is live, split panes for additional agents:

```bash
tmux split-window -h -c "$PWD"
tmux split-window -v -c "$PWD"
tmux select-layout tiled
```

5. Start one agent CLI in each pane. If the lead is managing the roster, let the lead send the rebind prompt to each pane; otherwise give each pane `start codorq` or the explicit rebind prompt above.

6. Verify that each pane is bound:

```bash
tmux list-panes -a -F '#{pane_id} #{session_name}:#{window_index}.#{pane_index} #{pane_title}'
```

Expected result: pane titles show the Codorq display names from the workspace roster. If a pane remains `unbound`, have it run `identity-proof-mint` from the current pane with its recorded runtime session id and follow the returned action. Exact same-session/same-live-pane recovery preserves the old agent id, including when the session row is missing; a different session requires the operator-approved takeover workflow. A proof means `identity_adopt`. Only `identity_continuity_unrecoverable` permits exactly one replacement registration; after that succeeds, the lead reassigns the old identity's durable work to the replacement with its existing authorized execution roles. Lead recovery requires separate explicit operator authorization. A failed tmux inspection is not proof of absence: `previous_pane_unverifiable` never permits a replacement; restore reliable inspection before minting a fresh proof.

After an unplanned restart, resume the exact saved conversation and mint in the actual current
pane. Do not recreate old pane numbers: the runtime can verify a pre-boot process or a dead process
from an earlier server at its recorded socket, then preserve its same-session identity. Missing
evidence still fails closed; see the [restart evidence contract](TOOLS_REFERENCE.md#identity_adopt).

After a machine crash, tmux-resurrect, or a mass pane restart, do not treat restored
processes or titles as a recovered fleet. Each pane must reclaim and bind its own
identity, the prior lead should be reclaimed before a new lead claim is attempted,
and the lead must audit active task assignments before routing resumes. Follow the
canonical [post-crash recovery checklist](TMUX_OPERATOR_CHEATSHEET.md#recover-after-a-machine-crash-or-tmux-restore).
When the restart is deliberate, prepare it with the shipped
[planned maintenance and machine restart runbook](USER_MANUAL.md#planned-maintenance-or-machine-restart)
instead: routing is drained first, every required participant checkpoints and exits, and the
runtime stops last. After boot, the runtime starts first and every logical slot is verified before
routing resumes.

For coworker zip handoffs, this is the supported manual v0. A future cockpit launch flow should create the tmux session, panes, roster, and initial prompts from the UI, but the underlying rule stays the same: the lead pane binds first, then the lead verifies that worker/reviewer/QA panes have bound themselves before routing work.

Before using terminal-backed agents, configure tmux pane titles on the host machine:

```tmux
set -g pane-border-status top
set -g pane-border-style 'fg=colour39'
set -g pane-active-border-style 'fg=colour214,bold'
set -g pane-border-format '#{?pane_active,#[fg=colour214 bold],#[fg=colour39]} #{pane_index} #{pane_id}: #{pane_title} '
set -wg allow-rename off
set -wg allow-set-title off
set -wg automatic-rename off
```

Reload with `tmux source-file ~/.tmux.conf` or restart tmux. The border shows both pane index and stable pane id before the Codorq title, so even an unbound title still leaves a visible tmux target. The `allow-set-title off` line prevents agent CLIs from overwriting Codorq's pane labels with their own prompt or task titles.

See [`TERMINAL_CONTROL_PLANE.md`](../architecture/TERMINAL_CONTROL_PLANE.md) for:
- prerequisites and install hints (tmux required, wezterm optional)
- lifecycle of a workspace launch
- failure modes and recovery for tmux missing, wezterm missing, panes/windows closed externally
- operator cheat sheet (`tmux attach`, kill-session, list-panes)

For day-to-day pane inspection and recovery commands, see the [Tmux Operator Cheat Sheet](TMUX_OPERATOR_CHEATSHEET.md). It covers listing panes, reading recent output, sending one `c`, pasting longer prompts safely, clearing partial input, setting pane titles, manually replacing one agent in a pane, and deciding when to use tmux versus Codorq channels.

## First Execution Loop

Codorq uses terminal-backed workspace participants as the primary execution plane for real coding work. Scheduled helper jobs (unattended, non-terminal automation slots for bounded recurring work) are planned but not yet implemented.

Use this order:

1. Open `Workspaces` in the web UI.
2. Confirm the active lead.
3. Create the first tasks in `draft`.
4. Add `acceptanceCriteria` and `testPlan`.
5. Move ready tasks to `ready`.
6. Let implementers take them to `in_progress` only when starting implementation in the same turn.
7. Move work to `ready_for_review`.
8. Let reviewers take work to `review_in_progress` only when starting review in the same turn, then create review findings where needed.
9. Move work to `ready_for_qa` after review. Git work needs a full `evidence.commit` object ID and a valid `evidence.branch`; partial evidence reports preserve these omitted identity fields. Return candidate changes or incomplete QA approvals through implementation and independent review, never QA-side backfill.
10. Let QA take work to `qa_in_progress` only when starting QA in the same turn, then record QA results.
11. Choose the final destination before execution. Local or non-repository results close at `done` after independent QA PASS with an accepted same-task result; repository tasks go to `tested`. A QA-passed task is not delivery completion: the assigned developer prepares local integration and delivery evidence, then the lead verifies the selected gates.
12. For Git work, the integration owner integrates all compatible accepted candidates as one batch, serially in a clean dedicated integration worktree, keeping each task's commits, validates the combined result once, records the selected gates, and promotes the verified result before the next task begins. See [Task completion and delivery](TASK_COMPLETION_AND_DELIVERY.md) for examples and local-only integration.

For the full operator workflow, task statuses, allowed transitions, and board drag-and-drop behavior, see the [User Manual](USER_MANUAL.md).

## Human Operator Workflow

A human should use the UI for:
- workspace creation and selection
- lead override
- task creation and editing
- quick finding actions
- QA evidence entry
- posting structured instructions into workspace channels

The human sender name defaults to `HUMAN` unless overridden by:
- `CODORQ_HUMAN_NAME`
- `HUMAN_NAME`

### Scheduling work into releases

Grouping work into releases, running more than one release at a time, and controlling
which tasks may start are all covered in one place:
[Release Planning: Operator Guide](RELEASE_PLANNING_OPERATOR_GUIDE.md). Start with
[Execution policy](RELEASE_PLANNING_OPERATOR_GUIDE.md#execution-policy-what-actually-gates-dispatch),
because the setting that decides whether a task can start is not the release's lifecycle
state and that catches people out.

## Hook Automation

If your agent runtime supports lifecycle hooks, wire these scripts:
- `scripts/hooks/codex-session-start.sh`
- `scripts/hooks/claude-session-start.sh`
- `scripts/hooks/antigravity-session-start.sh`
- matching `*-session-end.sh`
- optional `*-post-response.sh`

Helpers:

```bash
npm run dev -- hooks-doctor
npm run dev -- hooks-install
```

After upgrading Codorq, rebuild `dist` and run `node dist/index.js skills-sync --agents codex,claude,antigravity` to sync the bundled guidance. Review any skill-drift warning before syncing customized local skills. The recipient archive includes `templates/skills/`. Claude hook upgrades also require `node dist/index.js hooks-install --agents claude` and `node dist/index.js hooks-doctor`; see [Claude hooks after an upgrade](CONFIGURATION.md#claude-hooks-after-an-upgrade).

Codex note:
- Codex is wired through a notify fallback rather than native lifecycle hooks.
- Durable startup registration for Codex now happens through `scripts/codex-notify.mjs`.
- To auto-register a Codex session into a workspace on startup, export:

```bash
export CODORQ_WORKSPACE_ID="sample-workspace"
export CODORQ_AGENT_ROLES="dev"
```

Operator notifications:
- Required human-action and approval requests appear in the UI immediately.
- The UI records typed approval/denial before any terminal-input fallback is used.
- Slack alerts are disabled by default. To relay unanswered requests after the default 60 second delay,
  configure `CODORQ_NOTIFY_BACKENDS=slack`, `CODORQ_NOTIFY_SLACK_ENABLED=true`, and
  `CODORQ_NOTIFY_SLACK_WEBHOOK_URL`.
- Slack payloads include workspace, agent display name, task context when known, and redacted request
  text; review sensitive commands in Codorq before approving.
- Use `CODORQ_NOTIFY_SLACK_DRY_RUN=true` first to verify the payload without sending it.

## First Validation Checklist

Run this after setup:

1. MCP health endpoint responds.
2. Each client sees Codorq MCP tools.
3. Web UI loads.
4. Workspace list loads.
5. At least one agent is registered in a workspace.
6. You can create a task from the UI.
7. You can post a structured message to `workspace/<id>/lead`.

## Backup Before Rollout or Cleanup

Before cleanup, migration, upgrades, or broader internal rollout, back up Codorq's durable state. The runtime history lives in the configured database plus local memory/event files, not just in terminal sessions.

Use the [Backup and Restore Runbook](BACKUP_AND_RESTORE.md) for Postgres backup commands, historical SQLite source archiving, restore steps, validation checks, and the list of disposable tmp/cache artifacts that should not be treated as durable state.

### Database upgrades

Back up the database and data directory before installing an update. From the new installation, run `npm run db:status`, apply pending migrations with `npm run db:migrate`, then confirm the status again. Use the same database and `CODORQ_DIR` as the previous installation. Follow the [upgrade steps](QUICK_START.md#9-upgrade-an-existing-installation) for hooks, restart and rollback.

### Five-phase task mapping on upgrade

The source includes an additive compatibility migration for the five-phase model. The operator workflow in this guide still uses the task statuses listed in the [User Manual](USER_MANUAL.md#task-lifecycle). The presence of a compatibility migration does not qualify an installed five-phase cutover.

## Reporting Codorq Issues

For a runtime, installation, or tooling issue, prepare a local feedback or diagnostics bundle for review:

- Capture a minimal report locally: startup logs, `curl http://127.0.0.1:8787/health`, MCP client config snippet, your platform/Node/npm versions, and the exact commands that reproduce the problem.
- Include the originating workspace id, the agent display name where appropriate, and what you expected vs what happened.
- Give the redacted bundle to your operator for review and manual sharing. [SUPPORT.md](../../SUPPORT.md) lists the channels for ordinary issues and private security reports.

### Generate a local feedback bundle

The `feedback` command creates a local, reviewable bundle under `${CODORQ_DIR}/feedback` by default. It writes a Markdown summary plus a redacted diagnostics JSON sidecar. It never uploads automatically.

```bash
npm run dev -- feedback --notes "What happened, what you expected, and the command you ran"
npm run dev -- feedback --notes-file ./feedback-notes.txt
npm run dev -- feedback --workspace my-workspace --since 2026-06-01T00:00:00Z
```

Review both generated files before sharing. The bundle includes runtime version/config summary, selected workspace/task context, recent redacted runtime logs, matching diagnostics incidents, and your operator notes. Obvious tokens, API keys, passwords, and bearer tokens are redacted, but you should still inspect the files before sending them.

If the UI is down, use the CLI path above. The default output path is `${CODORQ_DIR}/feedback/codorq-feedback-<timestamp>.md` with a `${CODORQ_DIR}/feedback/codorq-feedback-<timestamp>.diagnostics.json` sidecar. If MCP is unavailable, write a short local notes file with expected behavior, actual behavior, reproduction steps, workspace id, agent display name, and whether terminal excerpts are included, then pass it with `--notes-file`.

### Generate a GitHub-ready issue report

The `diagnostics` command collects recent runtime incidents (MCP tool errors, failed task transitions, hook/tmux/binding failures, agent-authored reports) from the local logs and can export them as a sanitized, GitHub-ready issue:

```bash
# Full local diagnostics report (Markdown) or JSON bundle:
npm run dev -- diagnostics                 # ./codorq-diagnostics-<ts>.md
npm run dev -- diagnostics --json          # ./codorq-diagnostics-<ts>.json

# GitHub-ready issue report (title, expected/actual, repro context,
# environment, related task/workspace refs, sanitized log excerpts):
npm run dev -- diagnostics --issue                       # ./codorq-issue-<ts>.md
npm run dev -- diagnostics --issue --title "task_update keeps failing"
npm run dev -- diagnostics --issue --severity high --since 2026-06-01T00:00:00Z
```

Fill in the generated report's expected behavior and reproduction steps. Review the report for private material, then give it to your local operator for manual sharing through [SUPPORT.md](../../SUPPORT.md). Use `--workspace <id>`, `--source <substr>`, `--severity`, and `--since <iso>` to scope which incidents are included.

When opening a GitHub issue, attach the reviewed feedback bundle or diagnostics report and include expected behavior, actual behavior, reproduction steps, environment, related workspace/task ids, and whether any terminal excerpts are included. Terminal excerpts are optional; keep them short and redacted.

### Future optional auto-submit model

Codorq does not currently auto-submit support reports. If an online submission mode is added later, it must use this consent model:

- Disabled by default. Installing or running Codorq must not enable report submission.
- Explicit opt-in. The operator must configure the target URL or GitHub repository and confirm the feature before any send is possible.
- Preview before send. Codorq must render the exact Markdown/body, attachments, redaction summary, and destination before submission.
- Dry-run first. Operators must be able to run the same flow in a no-send mode that exercises redaction and destination validation without network submission.
- Consent is revocable. The UI/CLI must expose a one-click disable or revoke action and clearly show whether auto-submit is enabled.
- Durable audit. Codorq must record the last-sent audit log entry locally, including timestamp, destination, bundle/report file path, redaction summary, and the operator or approval record that authorized the send.
- Redaction gate. Submission must fail closed if known secret patterns are still present in the rendered example, report body, or attachments.

Agents prepare a local report and hand it to the operator for review before sharing.

## Optional Semantic Search

If you want broader memory recall, enable semantic search on the server process.
See [Configuration](CONFIGURATION.md) for the full environment variables and example command.

## Where To Go Next

- [User Manual](USER_MANUAL.md)
- [Memory vNext](../memory/MEMORY_VNEXT.md)
- [Hooks and maintenance](CONFIGURATION.md#hooks-and-maintenance)
- [Agent Guidelines](../agents/AGENT_GUIDELINES.md)
- [Role Guides](../agents/ROLE_GUIDES.md)
- [Tools Reference](TOOLS_REFERENCE.md)
- [Multi-Agent Plan Execution](../agents/MULTI_AGENT_PLAN_EXECUTION.md)

## Context reset receipts

The verified `workspace_my_work` check-in delivers `continuation` before queue instructions: the complete latest own-agent checkpoint, or an explicit `cachedPath` for a large record. Read it completely before resuming or claiming work. Use the transport-bound `agent_checkpoint_get` fallback if the file expired; `expectedCheckpointId` reports when a newer record superseded it. Memory digest line references and bounded hook summaries do not count as restoration. Reconcile stale, prior-session or superseded continuation with current durable tasks; it never binds identity or grants claim authority. An absent checkpoint is explicit and does not require a new checkpoint or operator attendance.

Verified reset events reconcile matching context lifecycle cycles automatically. Native compact records are read from a bounded 32 MiB source tail, and Codex collector diagnostics retain the sanitized reset outcome independently of measured usage. Compact requires an explicit client transcript/rollout boundary with a fresh event timestamp; clear requires the installed SessionStart hook, session rotation and the same client process lifetime. Low usage, slash delivery and pane coordinates alone do not prove a reset. Missing or mismatched evidence leaves the cycle for operator/lead disposition. When a Codex rollout uses a different native ID from the canonical runtime session, reconciliation additionally requires the current bound provider process to own exactly one rollout under the supported Codex sessions root. A Node launcher may resolve only its single direct Codex child. Bounded read-only process/open-file probes and process, source and binding rechecks must succeed; unavailable or ambiguous evidence reports `reset_source_unverified`. Notifier IDs, filenames and retained native aliases alone cannot authorize this mapping. The canonical lifecycle scope and explicit event ordering remain unchanged, including after uncertain command submission; session metadata is not rotated. See [context lifecycle policy](CONFIGURATION.md#context-lifecycle-policy-workspacemetadatacontextpolicy) for native autocompaction limits and recovery.

Task worktree retirement requires `metadata.worktreePath` to record the exact task tree. The tree must belong to the workspace primary repository (the same common Git directory), be registered there, and satisfy the existing owner, candidate, clean-tree and process checks. Missing binding or a foreign clone refuses cleanup even when branch and commit match. The binding is checked again after the retiring receipt.

When removal is unsafe or a consumer still needs a delivered task source, the current verified workspace lead may record `deliveryReceipt.cleanup.state: "retained"` instead. The source remains present: `retained` grants no move, removal or provider-change authority. Approval requires the exact original task/source-evidence path and accepted source identity, a concrete `reason`, the recorded source owner's `ownerAgentId`, and a `nextAction` naming the cleanup action or trigger. An original standalone clone recorded only in its source evidence, with no top-level `metadata.worktreePath`, also qualifies when it has its own `.git` at that exact path and every evidence path names it; its approval and close must come from the transport-bound lead. Without the top-level path, a linked worktree also qualifies when it is registered in a real standalone clone laid out for the source owner (not the workspace checkout) and its `.git` file and that clone's `worktrees/<name>/gitdir` name each other. A clean standalone clone whose HEAD now holds another tested or done task's QA-accepted branch and commit, recorded at the same path, still retains this task's source while the accepted branch points exactly at the accepted commit; HEAD is never moved. Other linked worktrees and shared custody still need both records. The source and follow-up remain visible in the delivery plan and release report after closure. All candidate, review, QA, current-target integration, push/CI and explicit install/operator/deploy/package gates still apply; retirement checks and `no_worktree` rules are unchanged.

**Codex notify ownership:** without verified pane evidence, notify does not create an agent or
restart channel presence. It may reuse an active matching thread identity; an absent identity
produces a diagnostic. Thread-only telemetry does not renew liveness. Recover from the owning
pane with `c` and the existing identity, never by registering from shared-daemon ancestry.

Scheduler wake recovery is scoped to the task assignment that received the wake. An abandoned wake is terminal and performs no further task writes or assignment removal. Recovery checks the current owner, stage and recorded assignment generation; older wakes cannot clear a later review or QA assignment. A successful scheduler write advances the in-memory graph row version for subsequent same-cycle assignment, while stale concurrent writers still lose the status/version compare-and-swap. Release holds, separation of duties and the single Enter recovery limit remain in force.


Manual context reset reminders: a written checkpoint acknowledges the request, not the reset. An `awaiting_operator` `/clear` or `/compact` cycle remains in the Cockpit operator action inbox and workspace lifecycle checks with the named agent, pane, requested action, latest measured usage (including its sample timestamp) and request age. Terminal output and ordinary check-ins do not dismiss it, and assigned work and normal wakes continue. The runtime posts operator reminders to the workspace Instructions feed and configured notification backends using `contextPolicy.cooldownMinutes` (default 20 minutes; reminders have a one-minute minimum even when directive cooldown is zero). Reminder timing and hard-threshold escalation are stored on the same cycle and survive restarts. Fresh calibrated usage at `hardPct` raises operator attention immediately after acknowledgement; stale measurements never prove a reset or a new hard escalation. No repeated checkpoint, duplicate cycle or advisory slash-command injection is required. In **Admin → Context policy → Open lifecycle cycles**, complete only after verifying the actual reset, use Retire for an explicit dismissal, or Retry for a new request. Verified reset receipts, explicit disposition, identity replacement or disabled family policy stop reminders. Acknowledged manual requests no longer expire automatically after 24 hours. Automatic mode still uses the existing checkpoint-gated capability allowlist.

The top workspace picker controls Cockpit, its drilldowns, pending approvals and approval history together. A remembered workspace is restored before data views load, including direct Cockpit subview visits; only the picker’s explicit **All workspaces** selection requests global results. URL workspace scope takes precedence over the remembered choice.


Scoped operator holds stop new work during draining and pause continuation once settled. Runtime, managed Group and workspace holds compose, including family selection; ending one leaves other controls in force. Agents must respect the durable hold state. Use Cockpit or Admin/Workspace Control to review and change holds. See [Operator holds](USER_MANUAL.md#operator-holds).
### Configured agent names

To replace the default Alpha/Beta/Gamma names, use **Admin → Runtime config → Automatic agent names**, preview the list and save. This affects new automatically named agents only; existing and resumed agents keep their names and identity. See [the name-pool configuration](CONFIGURATION.md#automatic-agent-names).

### Optional WezTerm workspace window titles

Native window titles require the opt-in formatter in the [WezTerm setup guide](WEZTERM_WINDOW_TITLES.md). Agent pane labels and workspace tab labels remain separate. The read-only `scripts/wezterm-title-setup.mjs` helper prints a configuration recipe; it does not activate it or edit user files. Preserve the first existing `format-window-title` handler by composing `format(tab)` into it. Validate native title bars and Window menus separately from source/build checks.


## Family onboarding deployment gate

Fresh `agent_register` returns a runtime session and authenticates its original MCP transport. Missing pane evidence remains `needs_rebind`: run `node <serving-runtime>/dist/index.js terminal-evidence` in the client tool shell, then `session_start` on that same transport with the returned runtime `sessionId` and process-owned `primaryPaneId`. This read-only CLI ignores inherited pane hints and never uses the focused pane. A shared tool process outside the pane is refused. Reconnected identities require an in-pane single-use proof; public IDs, stale session errors and empty queues never authorize a replacement registration.

`npm run check:onboarding` verifies deterministic startup, explicit roles/model, binding, authenticated check-in, warm resume and negative ownership cases for Codex, Claude, Antigravity and OpenCode. It does not verify installed clients. After building the exact candidate, `CODORQ_ONBOARDING_REPORT=/absolute/report.json npm run check:deployment` additionally requires the installed-client report described in [Preflight Smoke Matrix](PREFLIGHT_SMOKE_MATRIX.md). Recipient packaging runs this gate even with `--skip-build`. Missing, failed or unavailable clients remain explicit deployment gates; no all-family PASS is inferred from fixture or frontend checks. Human/system identities are non-client administrative families.

Antigravity native hooks resolve the project from documented `workspacePaths` consistent with the process-proven agy client's cwd, or from that client's cwd when workspace paths are absent. The hook's config-directory cwd and shell `PWD` do not select a workspace. Conflicting, ambiguous or unreadable process/project evidence refuses startup before registration; the path must resolve to an existing Codorq workspace. Numeric `invocationNum: 0` remains the only startup-context path. Later invocations retain native conversation continuity and the existing pane owner. Sanitized `antigravity_native_hook` receipts in the capture log (and hook stderr) record owner/project resolution, child stages, exit/timeout and emitted context/proof flags, using hashes for scope and omitting payload, proof tokens and raw child output. A new conversation in the same agy client and pane that the pane's previous conversation recorded registers as a rotation, like a Claude `/clear`: `agent-register` names the pane and keeps the identity only after proving the pane still runs the incumbent session's process. A restarted client is not a rotation. A failed presence stage records a fixed `reason` in its receipt stage (for example `registration_refused_live_identity`, `provider_process_unverified` or `unclassified`), never child text, and the start refusal says a presence failure does not disable Codorq MCP: a connected client keeps using its tools and follows any identity or transport refusal they return. A receipt that emitted context is not an authenticated check-in or installed-client PASS; activation and genuine owner-native invocation 0/1/2 evidence remain separate gates.
## Conversation image previews

Open a workspace's Conversation to preview captured raster images. Capture requires structured native image provenance; older XML-only attachment markers remain unavailable. See [Workspace Conversation](USER_MANUAL.md#workspace-conversation).

### Identity continuity after a tmux server restart

Keep the existing agent identity and use process-backed proof minting from its actual pane. The native provider conversation ID can differ from the canonical runtime session ID; `session_start.nativeSessionId` records that mapping, and recovery preserves the runtime ID and authorized roles. A native ID is never a credential or a substitute for caller ancestry. Unrecorded session changes still require the existing operator takeover procedure.

A retained `dead-pane` session can support recovery after its old lifetime is proven ended. A missing legacy terminal-binding session link can be resolved only from the exact canonical incumbent, source pane, local machine/socket and proven ended lifetime; a concrete mismatched link remains refused, and adoption rechecks before writing the recovered binding. Ignoring a reservation from an earlier server requires a matching recorded machine and socket, a definitely dead recorded process, and timestamps preceding the verified current server start. Current foreign owners and different machines or sockets remain refused. `pane_reservation_unverifiable` means a legacy reservation lacks provenance: preserve it and have the operator establish its origin and ended lifetime. Do not guess an identity, register a duplicate, edit production database rows, or treat a reused numeric pane ID as ownership proof. Installed/native recovery remains a separate validation gate.

Every real fixture command must use `env -u TMUX -u TMUX_PANE tmux -S <explicit-unique-owned-socket>`. `TMUX_TMPDIR` alone does not isolate an inherited `TMUX`. Before cleanup verify the exact socket, server PID and complete session inventory; prefer deleting only the exact owned fixture session, and stop if ownership is uncertain or any foreign session exists. Leave the default and shared tmux servers alone.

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
or release. Use the [standalone read-only review path](../agents/ROLE_GUIDES.md#standalone-read-only-reviews) to route existing work
through the lead-authorized `ready_for_review` handoff; role changes and direct pins
do not bypass planning, release or separation-of-duties gates.

### Task progress evidence

A short gap in task writes means progress is unknown, not confirmed stalled work.
See [evidence freshness and stall warnings](CONFIGURATION.md#task-progress-evidence-and-stall-warnings) for shared queue/watchdog
classification, task-linked pings and the bounded inspection policy. Passive liveness
is not task progress; no automatic interruption or recovery is authorized.

## First-installation guide

Use Node.js 22 on macOS or Linux; on Windows run the guide inside WSL 2. Native
Windows private ACL verification is not provided. Install and start PostgreSQL
using your platform's installer/package manager before installation. The guide
itself opens without PostgreSQL. No OS packages are installed automatically.

Run `npm run setup` from a built package and open its printed loopback URL. A source
checkout needs the backend and UI built first, followed by `npm run setup:build`.
That final command builds separate guide, worker and setup UI artifacts; it does
not start a server. Backend builds clean `dist/`, so rebuild setup last.

Opening the page reads the installation record only. Choose **Start setup**, select
optional clients, then **Check prerequisites**. This explicit check can connect to
the configured PostgreSQL target and inspect selected client files using a fixed
read-only command. Configure private `CODORQ_PG_*` values before starting the guide;
connection values are never entered into the web page. A missing record or
unreachable database does not establish a fresh installation.

**Install** runs a new check while holding a target lock before any setup write.
It claims an empty target, initializes the canonical schema, verifies migrations,
configures and reads back only selected clients, then records the version last.
Core setup works with no clients selected. Codex, Claude and Antigravity have fixed
setup adapters. OpenCode is shown with explicit remediation: deselect it, since
this package cannot configure it. tmux and psql are not core installation requirements.

Progress counts verified steps. Retry rechecks live state and resumes only a
matching private attempt journal and database marker. Interrupted creation without
a matching marker, foreign schema, unreadable records and uncertain ownership are
refused. Do not delete journals/markers to force adoption. Cancellation waits for
the current step; earlier database/client changes remain and are not rolled back.
A completed matching attempt is read back without rewriting its record. Setup
never starts clients or starts/restarts the runtime; start it explicitly afterward.

Existing records or database schema route to status and version-history guidance.
The first-install guide does not overwrite or upgrade an existing installation.

A reparented task inherits its workflow from the terminal ancestor in the same workspace and namespace. Intermediate parents are followed with a bounded cycle check, and explicit summary references must agree with that ancestor. Missing, foreign or cyclic ancestry returns no inherited workflow; the child's obsolete standalone state is not reused. Valid reparenting removes only an empty initial delivery/planning row; authored workflow metadata, briefs, starter content and approved or released states remain stored as historical child evidence and do not control inherited reads. Workflow start, approve, release and direct state upserts must address the root explicitly: a parented task is refused before any command writes, rather than returning its ancestor after writing the child. A current workspace lead can update workflow governance on an actively owned task while carrying unchanged metadata from supported workflow commands. This does not authorize changes to the claim owner, evidence, routing, holds or other operational fields, or bypass stage and separation-of-duties checks.

### Pending context-cycle authority

Pending lifecycle cycles keep their original issuance mode, threshold, timestamp and identity when retried. Current policy controls when a directive is requested; it does not rewrite that historical authority. Runtime reset wording and execution require both the issued and current modes to be automatic and the family/action to be allowlisted. Manual or missing issuance authority stays operator-driven after automation is enabled; a later advisory policy also restricts an automatic-issued request. Checkpoint acknowledgement uses the same rule. Disabling a family retains its existing retirement behavior. A fresh issuance requires the supported operator/lead retry or resolution path, rather than silently upgrading an old cycle. This conservative reconciliation does not change composer-size refusal, busy/input protection or critical-pressure boundary selection.


### Bounded Codex checkpoint directives

The runtime first uses the full lifecycle directive. After a proven no-write composer-budget refusal, a short `codorq-compact: @selector` or `codorq-clear: @selector` is available only to a verified Codex session that explicitly loaded and acknowledged the current protocol through `context_directive_protocol`. Read that exact selector/action to obtain the full cycle UUID, issued authority and checkpoint instructions. Public IDs, installed skill files and version labels do not establish a loaded contract. Missing or stale receipts/envelopes, or a still-too-small composer, mean no write. Input, busy-pane, identity, checkpoint-ready and reset-ownership gates still apply; no pane resize or budget increase. See [Context Directive Protocol](../agents/CONTEXT_DIRECTIVE_PROTOCOL.md).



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

## Task-first lead routing

Publish new work as executable, prioritized tasks with required roles; the runtime selects and wakes eligible agents. Channels supplement existing task coordination rather than replace task creation or ordinary dispatch. Direct assignment requires a recorded constraint. If pickup fails, inspect and resolve the actual gate or routing refusal, then verify the claim. See [lead routing guidance](../agents/ROLE_GUIDES.md#task-first-routing). This guidance does not change scheduler settings or bypass holds.

### Refreshing a ready Codex compact checkpoint

A fresh structured `capture_checkpoint` naming the same own automatic Codex compact cycle and action can refresh its `ready` checkpoint proof before any command claim. The runtime binds the exact newly written record; this does not acknowledge a different cycle or retry a delivered or uncertain command. An unrelated continuity write carries no reset authority. If its receipt reports `checkpoint_refresh_required`, or own `workspace_my_work` / `agent_checkpoint_get` continuation includes `checkpointRefreshRequired`, write a fresh own checkpoint with that exact cycle/action and require `written` / `ready`. Missing, foreign, replaced, expired or completed authority still refuses. Current policy, session/binding, usage freshness, threshold, busy/input and native permission gates remain independent; a ready receipt never proves compact occurred.
