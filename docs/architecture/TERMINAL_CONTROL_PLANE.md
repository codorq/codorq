# Terminal Control Plane

Operator-facing guide to tmux-backed terminal control, with optional WezTerm host integration.

## Overview

Codorq's terminal control plane gives one workspace a single tmux session that hosts one pane per active agent. tmux is the control layer for sessions, panes, pane titles, attach/detach, stable pane bindings, and prompt delivery into panes. WezTerm is only the current optional host integration for GUI chrome such as opening/focusing windows and setting tab/window titles. Agents run their CLI inside the tmux pane, in the worktree path Codorq prepares for them.

Terminal control is an enhancement, not a runtime dependency. Codorq can operate without tmux or WezTerm as a normal MCP-backed workspace runtime; in that mode, tasks, memory, channels, review findings, QA results, and workflow gates still work, while pane-specific actions such as focus, relaunch, prompt injection, and pane-title repair are unavailable.

Capability levels:
- **Generic terminal / Ghostty / no tmux:** Codorq core runtime only. Agents should register and call `session_start` so the runtime has a fresh MCP session, but no pane evidence is required. Agents can still receive `workspace_my_work`, work tasks, review, QA, write memory, and use channels. Prompt injection, terminal focus, and title repair are unavailable; wake falls back to MCP/operator attention.
- **Plain WezTerm without tmux:** MCP lifecycle works as above. When `WEZTERM_PANE` is available, Codorq can scope `agent-tab-title` to the current WezTerm pane via `wezterm cli set-tab-title --pane-id`, but tmux-only prompt injection and pane-border titles remain unavailable.
- **tmux without WezTerm:** tmux session/pane layout, pane titles, pane bindings, attach/detach, missing-pane relaunch, and pane-level prompt delivery are available. Host-window launch/focus and GUI tab/window title management are unavailable.
- **tmux with WezTerm:** tmux pane control plus WezTerm host-window launch/focus and workspace tab labels. Native title bars and Window menus require the opt-in [workspace formatter](../user/WEZTERM_WINDOW_TITLES.md); configuration activation and native UI verification are separate from source/build checks.

## Release support matrix

This matrix is the release contract for current terminal behavior. It separates core MCP dispatchability from terminal wakeability: an agent can be fully dispatchable for task, review, QA, memory, and channel work even when Codorq cannot focus or type into its terminal.

### Terminal provider support

| Environment | Core MCP work | Channel-state / binding evidence | Title sync | Focus / relaunch | Prompt / wake injection | Release status |
|-------------|---------------|----------------------------------|------------|------------------|-------------------------|----------------|
| tmux + WezTerm | Supported | Supported through runtime session, channel-state, tmux pane evidence, and `terminal_bindings` | Supported: tmux pane title plus neutral/shared WezTerm tab title | Supported for the WezTerm host pane/window and tmux attach path | Supported when the pane is verified live, idle, current, and not protected by user input | Full current cockpit path |
| tmux without WezTerm | Supported | Supported through runtime session, channel-state, tmux pane evidence, and `terminal_bindings` | Supported for tmux pane titles | Partial: tmux attach/detach and pane targets work; GUI host focus is unavailable | Supported when the pane is verified live, idle, current, and not protected by user input | Supported terminal-control path without host GUI focus |
| Plain WezTerm without tmux | Supported | Supported through MCP runtime session; no tmux pane binding | Partial: `agent-tab-title` can set the WezTerm tab when `WEZTERM_PANE` is available | Partial: host-level title/focus capabilities are limited; there is no tmux pane model | Unsupported; wake is channel/operator attention only | Partial title-only host integration |
| Plain terminal / Ghostty-style / no tmux | Supported | Supported through MCP runtime session; no pane evidence required | Unsupported; helper no-ops when neither tmux nor WezTerm evidence is present | Unsupported | Unsupported; wake is channel/operator attention only | MCP-first fallback, not terminal-control mode |

Coverage used for this contract:
- `tests/session-start-binding-materialize.test.ts`, `tests/agent-liveness-integration.test.ts`, `tests/workspace-idle-report.test.ts`, and `tests/terminal-binding-continuity.test.ts` cover dispatchability, binding recovery, stale pane refusal, and no-current-channel-state behavior.
- `tests/wake-injection-guard.test.ts`, `tests/agent-prompt-stale-target.test.ts`, and `tests/task-assignment-auto-post.test.ts` cover guarded tmux wake delivery, busy/user-input refusal, placeholder handling, stale-target refusal, and scheduler assignment wake paths.
- `tests/terminal-provider-wezterm.test.ts`, `tests/terminal-launcher.test.ts`, `tests/tmux-orchestrator.test.ts`, `tests/runtime-session-tmux-metadata.test.ts`, and `tests/agent-tab-title-*.test.ts` cover host attach plans, tmux session layout, pane metadata, and title formatting/sync.

### Agent family support

| Family | Core MCP task/review/QA | tmux title/binding | tmux prompt/wake | Non-tmux behavior | Release notes |
|--------|-------------------------|--------------------|------------------|-------------------|---------------|
| Codex | Supported | Supported with pane-driven identity reconciliation and Codex notify/channel-state refresh | Supported on verified idle tmux panes, including known Codex suggestion placeholders and custom input protection | Supported for MCP work after `agent_register` + `session_start`; no terminal wake/control without tmux | Current primary release-smoke family for prompt delivery regressions |
| Claude | Supported | Supported with the same tmux binding/title path | Supported on verified idle tmux panes; prompt delivery still depends on current pane verification and input guards | Supported for MCP work after `agent_register` + `session_start`; no terminal wake/control without tmux | Shares the tmux control path; review/QA evidence should still include focused checks when changing prompt handling |
| Antigravity | Supported | Supported when pane evidence is present; identity continuity is handled through `scripts/session-channel-presence.mjs` and Antigravity skill guidance | Partial: use tmux wake only when current pane evidence and input guards verify the target; do not claim parity with Codex live prompt behavior without a family-specific smoke | Supported for MCP work after `agent_register` + `session_start`; no terminal wake/control without tmux | Active Google-family path is `antigravity` / `agy`, not a separate `gemini` family |

Known gaps are tracked as follow-up tasks rather than hidden in this document. In particular, Ghostty-style terminals are currently a no-terminal-control fallback, and Antigravity needs family-specific live prompt/title smoke coverage before release notes can claim full tmux prompt parity.

### What it does

- Creates one tmux session per workspace, named `codorq-ws-<slugified-workspace-id>`.
- Spawns one pane per agent in the workspace roster, with a lead-on-top layout (top 30% for the lead, followers split the bottom 70% horizontally).
- Sets pane title from the current Codorq `displayName` / `operatorLabel`, plus compact role/model/work-state hints. The durable agent record is the source of truth; tmux pane titles are synced projections and are refreshed after register, re-register, session start, heartbeat, agent update, and `workspace_my_work`.
- When two live agents in the same workspace would otherwise show the same display name, the pane title adds a short disambiguator so the operator never sees duplicate live-looking callsigns.
- When WezTerm is available, opens a host window attached to the tmux session and sets its tab + mux window title to `<workspace> · [tmux]`. The optional Lua formatter derives the native title from that window's active tab.
- Persists the pane↔agent mapping in `terminal_bindings` so the cockpit can show liveness.
- Repeated launches are idempotent: an existing session is reused, only missing panes are respawned.
- Channel messages remain durable runtime state and are consumed by agents through `workspace_my_work.channelAttention`. When a channel post explicitly targets `workspace/<id>/agent/<agentId>`, `workspace/<id>/role/<role>`, `workspace/<id>/lead`, or matching `metadata.audience`, the runtime may send a short tmux wake prompt to verified live terminal bindings. The prompt only names the topic/reason and tells the agent to run `workspace_my_work`; it never pastes the channel body into terminal input. A role topic or role audience is a broadcast, so it wakes only an idle role holder that already owns assigned actionable work (what `workspace_my_work` reports as `assignedToMe`); unassigned role work reaches exactly one agent through scheduler dispatch, which writes the assignment before waking it, and every other role holder stays quiet. If the workspace or agent is paused, the target is busy, user input is present, cooldown is active, or no live terminal binding exists, the message still stays in channel history and the wake is skipped with a scheduler audit entry.

### Pane-prompt authorization

`workspace_agent_prompt` is identity-bound. The MCP transport must resolve to a live workspace
agent through a binding it earned with `agent_register` or `session_start`; an identity the
dispatcher merely inferred from a tool argument does not count, so naming another agent in
`actorAgentId` cannot create the occupant it then claims to be. A supplied `actorAgentId` is
accepted only when it matches that transport occupant. The
caller may target its own pane, while the locked workspace lead may target another workspace
agent. Cross-agent scheduler/system delivery stays internal, and `POST /api/agents/:id/send-input`
is the explicit operator-authored route. The scheduler wake record carries `promptAuthor` and, for
agent calls, `actorAgentId`, so operator and agent actions are distinguishable.

All pane prompts are capped by `CODORQ_PANE_PROMPT_MAX_BYTES` (4096 bytes by default). C0, DEL,
and C1 control characters are refused; newline and tab remain allowed. Authorization and content
refusals are recorded as skipped scheduler wakes and never reach tmux.

### What it does NOT do

- It does not spawn or manage the agent process *outside* the pane — only the CLI inside the pane.
- It does not manage worktree creation. The control plane consumes a worktree path the caller provides.
- It does not arbitrate which agent is the lead, or what command each agent runs.
- It does not require WezTerm. Without WezTerm, you get a tmux-only degraded mode from any terminal emulator that can attach to tmux.
- It does not make tmux mandatory for Codorq itself. Without tmux, Codorq still coordinates work through MCP, but UI terminal-control actions are disabled.
- It does not make terminal wake delivery a source of truth. Channel history, task state, review findings, QA, and memory remain authoritative even when a wake is skipped or tmux is unavailable.

## Prerequisites

| Tool | Required? | Used for |
|------|-----------|----------|
| `tmux` | Required only for terminal-control mode | Session, panes, layout, titles, prompt input, attach/detach |
| terminal emulator | Required only to view local terminals | Displays the tmux session; can be Terminal.app, iTerm2, Ghostty, Alacritty, WezTerm, or similar |
| `wezterm` | Optional host provider | Host window, tab/window titles, activation/focus |

### Install hints

**macOS** (Homebrew):

```bash
brew install tmux
brew install --cask wezterm    # optional
```

**Linux** (Debian/Ubuntu):

```bash
sudo apt-get install -y tmux
# WezTerm: see https://wezterm.org/install/linux.html (no apt package in mainline)
```

**Windows (WSL2):**

tmux and the Codorq runtime run inside a WSL2 distribution; WezTerm is installed on the Windows host and opens a window that attaches to the WSL session.

1. **Enable WSL2** (run once in an elevated PowerShell or Windows Terminal): follow the official guide at [https://learn.microsoft.com/en-us/windows/wsl/install](https://learn.microsoft.com/en-us/windows/wsl/install). Choose Ubuntu or another Debian-based distribution.

2. **Install tmux inside WSL** (run inside the WSL shell):

```bash
sudo apt-get install -y tmux
```

3. **Install WezTerm on the Windows host:** download the installer from [https://wezterm.org/install/windows.html](https://wezterm.org/install/windows.html).

4. **`~/.wezterm.lua` — declare a WSL domain and default launcher:**

```lua
local wezterm = require 'wezterm'

return {
  wsl_domains = {
    { name = 'WSL:Ubuntu', distribution = 'Ubuntu' },
  },
  default_domain = 'WSL:Ubuntu',
  -- replace <slug> with the Codorq workspace slug (workspace id, lowercased, non-[a-z0-9_-] -> '-')
  default_prog = { 'tmux', 'attach-session', '-t', 'codorq-ws-<slug>' },
}
```

To open a new tab that attaches tmux from an existing WezTerm window:

```bash
wezterm cli spawn --domain-name WSL:Ubuntu -- tmux attach-session -t codorq-ws-<slug>
```

5. **Troubleshooting:** if `wezterm cli` cannot reach the tmux session, confirm the `distribution` value in `~/.wezterm.lua` matches the WSL distribution name shown by `wsl -l -v` exactly (it is case-sensitive).

Verify:

```bash
tmux -V       # must succeed for terminal-control mode
wezterm --version    # ok if missing — tmux-only mode kicks in
```

## Lifecycle

```
operator clicks Launch
  └─► POST /api/workspace-launch        (src/web/routes/workspace-launch.ts; add-agent: POST /api/workspace-launch/add-agent)
       │
       ├─► tmux-orchestrator
       │     • ensureTmuxInstalled()                    (throws TmuxNotInstalled if missing)
       │     • build session name: codorq-ws-<slug>
       │     • if session exists: list pane titles, respawn only missing panes
       │     • else: new-session -d, applyLayout(splits), spawn each pane
       │     • per pane: set pane title, cd <worktree> && <command>
       │
       ├─► wezterm-controller (if installed)
       │     • cli spawn --new-window -- tmux attach-session -t <session>
       │     • cli set-tab-title / set-window-title
       │     • fallback signal if wezterm missing — no exception thrown
       │
       └─► terminal_bindings persisted (one row per agent, src/core/terminal-bindings.ts)
             • status starts 'live'
             • heartbeats keep it 'live'
             • 10s < age ≤ 60s → 'stale'
             • age > 60s        → 'transport_dead'

reaper (src/core/agent-liveness-reaper.ts) sweeps stale/dead bindings and emits SSE: agent.heartbeat / session.ended
```

## Pane identity adoption

One physical pane keeps one `agentId`. A pid change on that pane — CLI restart, `resume`, or the
`SessionStart` that follows an auto-compact — hands the pane a brand-new durable session id, so the
id / session / roster signals in the register ladder all miss. Registration therefore also matches on
the pane itself: the stable tmux pane id (`tmux_pane_id`, the `%N` from `$TMUX_PANE`) that the
presence hook passes as `--primary-pane-id` and the CLI forwards into `agent_register`. The pane
coordinates (`tmux_session_name`, `tmux_window_index`, `tmux_pane_index`) are stored next to it as
the mutable wake address, re-resolved from the id before delivery; a pane index moves on every pane
close, insert or `swap-pane`, so it is never the identity key on its own. Binding rows written before
the pane id existed fall back to positional matching.

The shared decision lives in `choosePaneCoordinateReclaimId` (`src/core/register-identity-helpers.ts`)
so the SQLite and Postgres register paths cannot drift:

- A retired row bound to the pane is adopted outright.
- A still-`active` row is adopted as soon as the pid recorded on its session is gone. That is the
  common case and it must not wait: an immediate restart leaves a dead pid behind a heartbeat that is
  still seconds fresh, so a heartbeat-only rule would churn for up to `IDENTITY_GUARD_LIVE_SESSION_MS`.
  Without a pid on the session, the heartbeat is the only evidence and that window applies.
- A running pid, or a pid-less session still being touched, is a genuinely live foreign occupant and
  is refused (`pane_candidate_session_live`). That refusal covers the whole pane, not just the one
  candidate: duplicate `live` bindings can put several rows on one pane, and adopting an older stale
  row around a live occupant would let the follow-up `replaceOtherSamePaneClaims` mark the live
  binding replaced and hijack the pane. Candidates are pre-scanned for a live occupant before any
  adoption, so candidate ordering never decides this.
- When the pane adoption stepped over a verified-dead pid, the downstream runtime identity guard
  honours that decision for exactly that session instead of refusing on its still-fresh heartbeat.
  Every other conflict still refuses the reclaim and falls through to a fresh id.
- A lead identity is adopted only while the authoritative `workspaces.lead_agent_id` still designates
  it, so the lead pointer never slides onto a churn label and is never inherited by an unrelated pane.
- A **tombstoned** identity is never adopted or warm-started (`pane_candidate_tombstoned`). Tombstoned
  means superseded: unregistered with exit reason `pane-rotation`, or carrying
  `metadata.replacedByAgentId`. A plain `exit` / `crash` / `operator` / `rotate` retirement stays a
  reclaimable slot — `priorAgentId` reclaim and clean-exit reclaim depend on that.

On any reclaim the reaper-parked assignments of that identity are restored to it
(`restoreRecoveredAssignmentsToReclaimedAgent*`), role-compatibility permitting; otherwise they stay
unassigned rather than pinned to a dead id.

Refusals are logged as `agent-pane-coordinate-reclaim-refused` with the candidate ids and reason.
Coverage: `tests/pane-identity-adoption.unit.test.ts`, `tests/pane-identity-adoption.test.ts`.

Pre-stale keepalive and post-restart roster rehydration require positive process evidence; a surviving
pane or its title is never sufficient. The preferred evidence is the bound session pid, followed by a
live presence-daemon `watchPid` whose claim names the exact session. For harnesses such as Antigravity
that cannot provide either, the runtime accepts only the executable belonging to the bound family in
that exact pane (`agy`/Antigravity, `codex`, `claude`, or `opencode`). A shell, editor, build process, or
different family executable cannot refresh or revive the identity.

### Registration identity precedence

Registration resolves continuity from strongest to weakest evidence: an explicit `priorAgentId` /
`warmStartFrom`, the same durable runtime `sessionId`, an unoccupied launch-roster slot, the current
locked lead slot, the same stable pane id (coordinates only for rows without one), then a unique compatible display-name or logical-resume
candidate. An implicit warm start from the MCP transport is only a retry convenience: it must not
override a caller-supplied different runtime `sessionId`, which is explicit evidence for a new
session rather than a retry of the expired transport-bound identity.

This matters for concurrent first-time clients such as two OpenCode panes. They may legitimately have
the same family and `dev` role, but distinct MCP transports and pane coordinates must mint distinct
agent ids. Later registrations reclaim only the id named by their own `priorAgentId` or bound session;
they must not retire, rebind, or inherit assignments from the sibling pane.

Coverage: `tests/mcp-agent-register-auto-warm-start.test.ts`.

## Terminal identity reconciliation

Adoption keeps one pane on one identity, but it says nothing about identities whose pane is gone. The
heartbeat reaper judges liveness from the session pid and heartbeat alone, and an orphaned presence
process defeats both: it keeps touching the session of an agent whose pane no longer exists, so the
row stays `active` and `workspace_bootstrap` keeps reporting a phantom.

`decideTerminalPhantoms` (`src/core/terminal-identity-liveness.ts`) is the shared rule the SQLite and
Postgres reaper paths run alongside the heartbeat sweep:

- An identity whose bindings are **all** `replaced` is `bindings-replaced`. A successor owns the
  pane; no tmux call is needed to decide this. `replaced` is the only irreversible status:
  `stale` and `transport_dead` are repaired by the ordinary lifecycle (`touchLivenessAsync` revives
  a stale binding, `session_start` repairs both, and an agent that only lost its MCP transport
  recovers in its pane through `identity-proof-mint` / `identity_adopt`).
- An identity holding a `live` binding whose pane coordinates tmux no longer lists is `dead-pane`.
- An identity with no `live` binding whose `stale` / `transport_dead` bindings all name a pane id
  **and** a tmux server, and whose panes are all confirmed absent on that server, is `dead-pane`
  too: recovery happens in the pane, so once the pane is closed nothing can recover through it.
  One such pane still open keeps the identity, so a lost transport in a live pane is never retired.
  This is what left a stale agent dispatchable two days after its pane closed.
- An identity with **no** binding row at all was never terminal-backed (MCP-only, human,
  `terminalMode` `none`/`manual`) and is out of scope, as is one explicitly marked non-terminal.

Pane evidence is deliberately narrow, because the failure mode of a wrong verdict is mass-expiring a
live fleet:

- A missing, failed, or empty `list-panes` yields no snapshot, and every `dead-pane` verdict is then
  skipped rather than guessed at.
- A `%pane` id is local to one tmux server. Each binding records the server its pane lives on in
  `terminal_bindings.tmux_socket_path`: the caller's own socket when it reports one, otherwise the
  runtime's server only when the binding's session process (its recorded pid) provably runs inside
  that pane there. The same `%id` merely existing on the runtime's server proves nothing, since
  another server's pane can carry it; without that proof the row records no server. A binding with a recorded
  server is judged only against a snapshot of that server (`tmux -S <socket> list-panes`). A server
  that does not answer makes the binding unverifiable, and nothing is retired. The same server rule
  applies when a new binding displaces an older one on the same pane id, so an equal `%id` on
  another server is not the bound pane.
- A row without a recorded server (written before the column existed, or for a pane the runtime
  could not prove it hosts) is judged against the runtime's own snapshot as before for `live` bindings, and is
  never decided by the closed-pane rule for `stale` / `transport_dead` bindings.
- A binding whose tmux **session** is not represented in the snapshot at all (another tmux server,
  socket, or host) is unobservable from here and carries no verdict either.
- A `live` binding without pane coordinates carries no verdict.
- The snapshot is taken lazily and only once per sweep, and never at all when the scheduler is
  disabled — that runtime makes no tmux calls.

Expired phantoms are marked with `exit_reason` `dead-pane` / `bindings-replaced`, and a later
heartbeat cannot flip such a row back to `active`: the orphan process that created the phantom is
usually still running, so an unguarded `touch` would undo the sweep on the next tick. The way back is
`agent_register`, which re-establishes pane evidence and clears the exit reason. A registration that
names such an identity (`warmStartFrom` / `priorAgentId`) is refused with
`warm_start_target_retired_successor_owns_pane` while a live successor holds its pane (on the same
server when both rows record one), so an old CLI, notify or presence path cannot put a second
identity on that pane. The pane-less presence path (a Codex notify outside tmux) also no longer
warm-starts from a cached or scanned channel-state id; the server's session-id reclaim names the
session's real owner instead.

After an exit the identity therefore ends in one documented, non-dispatchable state: the agent row
is `expired` with `exit_reason` `dead-pane` or `bindings-replaced` once its pane is confirmed closed,
its session leaves `active` with it, and its bindings stay `transport_dead` / `replaced` as history.
An identity with no binding row at all has no pane evidence and stays governed by the heartbeat TTL.

The phantom classes are not the only expiries that stick. A heartbeat gap is its own class, and the
heartbeat TTL sweep stamps `heartbeat-ttl-expired`, which joins `dead-pane` / `bindings-replaced` and
the bound-session-process-dead reason in the non-reactivatable set. The reason is what the rest of the
runtime reads as "this expiry is final": while it is present, a heartbeat revives neither the
`agent_instances` row, nor the `sessions` row, nor the attached `terminal_bindings`, so a late or
in-flight `touch` cannot flip the identity back to `active` behind the sweep's back. Without it the
two halves of the runtime disagreed permanently — `workspace_my_work` answered `agent_not_active` and
told the pane to re-register, while the rebind guard refused that registration because the still-live
session read as `already live`.

Consequences worth knowing before debugging a swept pane:

- The way back is `agent_register` / `session_start`, which clears the exit reason and, with
  `priorAgentId`, reclaims the same agent id. `session_heartbeat` against a swept identity no longer
  revives it silently; it fails with `call session_start to (re)bind a session before heartbeating`.
- A lead lock the sweep left in `stale_locked` needs an explicit claim. The `touch` path does restore
  `stale_locked` to `locked` for a returning lead, but only while the identity is still revivable.
- A heartbeat gap or recoverable bound-process expiry retires the identity without freeing its slot:
  the callsign reservation is keyed on `REVIVABLE_EXIT_REASON_VALUES` (`heartbeat-ttl-expired`,
  `rotate`, and `bound-session-process-dead` while an unreplaced terminal binding remains), so a
  recoverable ghost keeps its operator callsign until the 24h reservation window ages out, the
  identity is superseded (`replacedByAgentId` / replaced binding), or it is deliberately
  unregistered. A stranger in another pane still gets a fresh slot; the returning owner keeps its
  own agent id and callsign through `warmStartFrom` or verified pane proof (`identity_adopt`). If
  a returning owner's callsign was already released after the 24h window and reallocated to another
  holder, `startRuntimeSession` reallocates the returning owner to a distinct non-colliding callsign
  before reactivation while keeping its `agentId`, roles, and bound pane.

Coverage: `tests/terminal-identity-liveness.unit.test.ts`, `tests/terminal-phantom-pruning.test.ts`,
`tests/liveness-ttl-expiry-deadlock.test.ts`, `tests/callsign-process-dead-reservation.test.ts`.

## Antigravity wake write boundaries

Ordinary wakes inspect running commands below the native composer in the final input snapshot,
then check the pane again before paste. A busy pane gets no paste or submit key. After paste,
submission and each retry require the entire composer to match the runtime prompt; a wrapped
operator continuation, clipped prompt, modal, or new command prevents submission and clearing.
Explicit protective busy-pane overrides keep their separate policy.

A generic wake refused before its first Enter is recorded as `inserted_unsubmitted`, with immediate
durable lead attention. In the same runtime process, a later scheduler tick can make one verified
Enter-only recovery before normal coalescing, after checking the original live agent/session/binding,
Antigravity process, current executable-work/release ownership gates, exact whole composer, and
native idle state. Empty or unreadable worker queues refuse all writes and notify the lead;
the retained prompt can recover once only after eligibility returns. Native input is re-probed
after asynchronous eligibility reads, together with fresh binding/session, pane-conflict and
original bound-session process proof. Unreadable identity proof refuses recovery. It never
pastes a second copy.
An identity change, operator edit, or unverified recovery leaves the composer untouched and informs
the lead. Ownership retained in memory does not survive a runtime restart; the durable lead message
remains the recovery route. This is delivery evidence, not proof that the agent consumed the wake.

## Lead-on-top layout

For a roster `[lead, dev1, dev2]`, the layout is:

```
┌────────────────────────────────────────────────────────┐
│                                                        │
│              claude-1 [lead]   (pane 0, top 30%)       │
│                                                        │
├────────────────────────┬───────────────────────────────┤
│                        │                               │
│  antigravity-1 [dev]   │   codex-1 [reviewer]          │
│  (pane 1, bottom 50%)  │   (pane 2, bottom 50%)        │
│                        │                               │
└────────────────────────┴───────────────────────────────┘
```

- Single-agent roster: one pane filling the whole window, no splits.
- No-lead roster: panes split horizontally across the full height.
- Pane border format: `<pane_index> <pane_id>: <pane_title>`. The pane index is quick to scan, the stable pane id (for example `%444`) is the safest tmux target, and the title can be either a bound Codorq display name or the unbound diagnostic title.
- Pane title format: `<displayName> <role/model hints> · <state or task>` — set via `tmux select-pane -T`. The `displayName` / `operatorLabel` remains the canonical identity; backend ids are diagnostic only.

## Failure modes

The control plane uses typed errors so callers can surface clean operator messages.

### tmux binary not installed

| Where | Source |
|-------|--------|
| Error class | `TmuxNotInstalled` (`src/terminal/tmux-orchestrator.ts:10`) |
| Code | `TMUX_NOT_INSTALLED` |
| Default message | `tmux binary not found on PATH` |

Behavior:
- Thrown by `ensureTmuxInstalled()`, which is the first call inside `createTmuxSessionForWorkspace`. No tmux command and no DB write happens before the throw.
- The HTTP launch path (`POST /api/workspace-launch`, `src/web/routes/workspace-launch.ts`) surfaces this as a `503` to the cockpit.

Recovery:
```bash
brew install tmux      # macOS
sudo apt-get install -y tmux   # Debian/Ubuntu
# then click Launch again
```

### tmux command failed mid-launch

| Where | Source |
|-------|--------|
| Error class | `TmuxCommandFailed` (`src/terminal/tmux-orchestrator.ts:18`) |
| Code | `TMUX_COMMAND_FAILED` |
| Carries | `args`, `exitCode`, `stderr` |

Thrown when a tmux invocation returns non-zero. Caller is responsible for cleanup (the orchestrator does not roll back partial pane spawns).

Recovery:
- Inspect the error's `stderr` field for the tmux message.
- If a partial session was created, kill it before retrying:
  ```bash
  tmux kill-session -t codorq-ws-<workspace-slug>
  ```

### WezTerm binary not installed (degraded mode)

| Where | Source |
|-------|--------|
| Error class | `WezTermNotInstalled` (`src/terminal/wezterm-controller.ts:3`) |
| Code | `WEZTERM_NOT_INSTALLED` |
| Default message | `wezterm binary not found on PATH` |

Behavior:
- `openWezTermForTmuxSession()` does **not** throw when wezterm is missing. Instead it returns a fallback signal:
  ```ts
  { ok: false, reason: 'wezterm_not_installed', message: 'wezterm binary not found; caller should persist binding with wezterm_window_id=null and surface tmux-only mode.' }
  ```
- The launch path persists the binding with `wezterm_window_id=null`.
- With a tmux target in the binding, **Focus** can select the pane inside tmux. Raising a host window requires WezTerm.

What it looks like: panes still exist in tmux, agent CLIs still run, heartbeats still flow. You can attach manually (see cheat sheet below).

To add WezTerm host integration on macOS:
```bash
brew install --cask wezterm
```

### WezTerm command failed mid-launch

| Where | Source |
|-------|--------|
| Error class | `WezTermCommandFailed` (`src/terminal/wezterm-controller.ts:11`) |
| Code | `WEZTERM_COMMAND_FAILED` |
| Carries | `args`, `exitCode`, `stderr` |

Thrown when `wezterm cli spawn` or a title-set call returns non-zero, or when `spawn` returns an empty pane id. The tmux session may still be live. Check it and attach from a terminal if it is still running.

### Pane closed externally

The tmux pane was killed outside Codorq (operator typed `exit`, network blip in `tmux attach`, agent CLI crashed).

Behavior:
- Heartbeats from the agent stop arriving.
- The reaper transitions the binding status:
  - 10s < `last_heartbeat_at` age ≤ 60s → `stale`
  - age > 60s → `transport_dead`
- Cockpit row shows the binding as stale, then transport-dead.
- SSE: `agent.heartbeat` is no longer emitted; eventually `session.ended` when the binding is deleted by the reaper or operator action.

If the bound tmux pane still exists, **Relaunch** restarts the agent CLI in that pane. If the pane has been removed, re-run `POST /api/workspace-launch` with the workspace's launch configuration. The workspace launch path reuses the existing session, keeps panes that match the launch layout, and starts the panes it still needs.

### WezTerm window closed externally

The host window was closed but tmux is still attached and panes are running.

Behavior: tmux side stays live, agents keep heartbeating, bindings stay `live`. The cockpit sees them as healthy. Only the host chrome is gone.

Recovery: focus the tmux session from the cockpit or attach manually:
```bash
tmux attach -t codorq-ws-<workspace-slug>
```

## Operator commands cheat sheet

For the day-to-day operator workflow, including direct `c` injection, safe long-prompt paste, reading pane output, and tmux-vs-channel guidance, see the [Tmux Operator Cheat Sheet](../user/TMUX_OPERATOR_CHEATSHEET.md).

That guide also explains the difference between tmux status messages, macOS notification banners, Codorq UI/channel attention, Slack/stdout notifications, and WezTerm redraw state. In short: tmux and WezTerm are display/control surfaces; Codorq task/channel state is the durable record. A macOS banner such as `Task: ready for review` is initiated by Codorq's notification backend for operator-relevant events, but its display duration is controlled by macOS.

```bash
# Attach to a workspace tmux session
tmux attach -t codorq-ws-<workspace-slug>

# Detach (inside tmux)
Ctrl-b d

# List all codorq sessions
tmux list-sessions | grep '^codorq-ws-'

# Kill one workspace's tmux session (forces full relaunch on next click)
tmux kill-session -t codorq-ws-<workspace-slug>

# Inspect pane titles in a session (verifies displayName-first pane titles)
tmux list-panes -t codorq-ws-<workspace-slug> -F '#{pane_index} #{pane_id} #{pane_title}'

# Verify WezTerm CLI is talking to a live wezterm instance
wezterm cli list
```

The workspace slug is the workspace id lowercased with any character outside `[a-z0-9_-]` replaced by `-`. Example: workspace id `My Workspace 1` → session `codorq-ws-my-workspace-1`.

## Operator tmux config

The orchestrator applies the options below to tmux sessions it creates (`codorq-ws-<slug>`). For tmux sessions started outside the orchestrator (e.g. the operator's own multiplexed session that hosts ad-hoc agents in a single WezTerm tab), apply the same options globally in `~/.tmux.conf`:

```tmux
# Show per-pane title in the pane border (visibility for agent titles)
set -g pane-border-status top
set -g pane-border-style 'fg=colour39'
set -g pane-active-border-style 'fg=colour214,bold'
set -g pane-border-format '#{?pane_active,#[fg=colour214 bold],#[fg=colour39]} #{pane_index} #{pane_id}: #{pane_title} '

# Stop tmux and child CLIs from rewriting pane titles every status-interval (~15s)
set -wg allow-rename off
set -wg allow-set-title off
set -wg automatic-rename off

# Keep tmux display-message output readable long enough for operators.
# This does not affect macOS notification banners.
set -g display-time 5000
```

After editing, reload via `tmux source-file ~/.tmux.conf` (or restart tmux). Without these options, titles set by the per-agent helper (`scripts/agent-tab-title.mjs`) either won't render or get wiped within seconds by tmux's default `automatic-rename` behaviour or by OSC title updates emitted by child CLIs.

The helper itself auto-detects the terminal:

- `$TMUX` set →
  - writes the per-agent title to the current pane via `tmux select-pane -t "$TMUX_PANE" -T <pane-title>`, and
  - writes a neutral workspace-level title (`<workspace> · [tmux]`) to the owning outer WezTerm tab via `wezterm cli set-tab-title --pane-id`. The pane id comes from `$WEZTERM_PANE` when available, the current tmux client's tty, or a current tty matched against `wezterm cli list`; this prevents a focused tab from receiving another workspace's title after attach or restart. Every pane writes the same value for its own outer tab. If the owning pane cannot be resolved, or `wezterm` is not on PATH, this step silently no-ops (the tmux pane title is still applied).
- `$TMUX` unset, `wezterm` on PATH → writes the per-agent title to the WezTerm tab via `wezterm cli set-tab-title --pane-id "$WEZTERM_PANE" <title>` when WezTerm exposes a pane id, falling back to `wezterm cli set-tab-title <title>` when it does not.
- Neither → silent no-op for title control. MCP task lifecycle remains available after `agent_register` + `session_start`; the session is treated as no-terminal-control rather than a ghost solely because tmux/WezTerm evidence is absent.

For tmux-backed self-started sessions, the presence hook also refreshes the title immediately after `agent_register`, once the durable `agentId` is known. Later post-response title refreshes can recover the same identity from `~/.codorq/channel-state` by matching the current agent process PID, so the helper still works when `CODORQ_AGENT_ID` was not exported into the parent CLI environment.

Compact display-name format: `<fam>-<model>-<ROLES>-<N>` (e.g. `cl-o47-LD-248`). Family abbreviations: `cl`/`cx`/`ag`/`hm`/`sy`. Model abbreviations include `o47`/`o46`/`o47-T`/`o46-T`/`s46`/`s45`/`s46-T`/`s45-T`/`h45`/`h46`/`gpt5`/`g3.1p-H`/`g3.5f-H`. Role letters: `L` lead, `D` dev (any synonym), `R` reviewer, `Q` qa — concatenated in `LDRQ` order, deduped. Unknown family/model maps to `?`; missing trailing integer in `agentId` drops the `-N` segment; `CODORQ_AGENT_DISPLAY_NAME` overrides verbatim.

## Shipped launch and recovery controls

- **`POST /api/workspace-launch` and `POST /api/workspace-launch/add-agent`** — shipped in `src/web/routes/workspace-launch.ts` and `src/web/routes/workspace-add-agent.ts`.
- **`terminal_bindings` lifecycle & reaper** — shipped in `src/core/terminal-bindings.ts` and `src/core/agent-liveness-reaper.ts`.
- **Cockpit Launch workspace wizard** opens from the Workspaces directory and submits the workspace launch request.
- **Agents → Roster** shows **Focus**, **Relaunch**, and **Pause/Resume**. Focus needs a binding with a tmux pane or WezTerm target. Relaunch needs a binding that resolves to an existing tmux pane. The roster enables Pause/Resume for bound agents and the action persists the agent's paused state.

The operator walkthrough verifies these controls on an installed release candidate.
