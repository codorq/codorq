# Tmux Operator Cheat Sheet

This guide shows the terminal commands an operator can use to inspect and control Codorq-backed tmux panes directly.

> **Tmux and WezTerm are optional.** The web cockpit is Codorq's primary operator surface. See [Getting Started](GETTING_STARTED.md). The runtime, tasks, channels, memory, review, and QA all work without tmux. Use this cheat sheet for direct terminal control, checking or repairing a pane binding, or debugging terminal automation.

Use it when:
- the web UI cannot focus a pane
- you want to verify which agent is in which pane
- you need to send one check-in prompt (`c`) to one agent
- you need to read the latest terminal output without attaching to tmux
- you are debugging Codorq terminal bindings

Codorq MCP remains the durable source of truth for tasks, findings, QA, memory, and approvals. Terminal text is only the execution surface. When an agent completes work, it must still update Codorq through MCP.

For a stale project CLI or sandbox-denied ancestry inspection, follow [Recovery CLI discovery and ancestry refusals](TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals); it also covers refreshing installed skills.

## Tmux vs Channels

Tmux and Codorq channels solve different problems.

Use tmux when you need to interact with one concrete terminal pane:
- send a single `c`
- paste a direct instruction into one agent's CLI
- read the last visible terminal output
- recover a stale input line
- inspect or repair a pane title

Use Codorq channels when the information must live in the runtime:
- assignment handoffs
- lead instructions
- workspace-wide announcements
- reviewer/QA notes that another agent must discover later
- operator attention messages
- audit history that should survive terminal restarts

The practical rule is: tmux is for terminal I/O; channels are for durable coordination. If you send something important through tmux, also record the durable instruction through `channel_post`, `task_update`, a review finding, QA result, or memory status as appropriate.

## Key Terms

- **Pane id**: tmux's stable pane handle, such as `%444`. This is the safest target when you have it.
- **Pane target**: tmux target syntax such as `codorq:1.2`, meaning session `codorq`, window `1`, pane `2`.
- **Pane title**: Codorq's human-readable label, such as `cx-example-reviewer reviewer | review ready`.
- **Terminal binding**: Codorq's durable row that links an agent id to tmux metadata.

Prefer pane ids (`%444`) for direct commands. Pane indices can change after splits, respawns, or relaunches.
Codorq-managed pane borders show both identifiers as `<pane_index> <pane_id>: <pane_title>`, so an unbound pane title still leaves a visible tmux target in the border.

## List Panes

List every pane, with target, pane id, command, and Codorq title:

```bash
tmux list-panes -a -F '#{session_name}:#{window_index}.#{pane_index} #{pane_id} #{pane_current_command} #{pane_title}'
```

Typical output:

```text
codorq:1.1 %0 node cx-example-lead lead | current
codorq:1.2 %444 node cx-example-reviewer reviewer | review ready
codorq:1.4 %2 node cx-example-dev dev/frontend/reviewer | active
```

Inspect one pane:

```bash
tmux display-message -p -t %444 '#{session_name}:#{window_index}.#{pane_index} #{pane_id} #{pane_pid} #{pane_current_command} #{pane_title}'
```

## Read Recent Output

Read the last 80 lines from a pane:

```bash
tmux capture-pane -p -t %444 -S -80
```

Read more history:

```bash
tmux capture-pane -p -t %444 -S -300
```

Read from a pane target instead of pane id:

```bash
tmux capture-pane -p -t codorq:1.2 -S -80
```

## Notification and Message Surfaces

Codorq terminal work can surface short messages in several places. They are not interchangeable.

| Surface | What it looks like | Controlled by | Where to find it later |
|---|---|---|---|
| tmux message | Short text in the tmux status/message area | tmux `display-time` | `tmux show-messages` or tmux prefix `~`; limited tmux history only |
| macOS notification | Native desktop banner, for example `Task: ready for review` | macOS notification settings plus Codorq's `macos` notification backend | macOS Notification Center when enabled; durable details remain in Codorq task/channel/UI state |
| Codorq UI attention/task feed | Cockpit rows, task state, channel/attention events | Codorq runtime | Codorq UI and MCP task/channel history |
| Slack/stdout notification | Slack post or runtime log line | `CODORQ_NOTIFY_*` settings | Slack channel or runtime stdout/stderr logs |
| WezTerm redraw | What the terminal emulator paints on screen | WezTerm/GPU/focus/rendering | Not a message store; verify true pane state with `tmux capture-pane` |

The macOS banner is Mac-specific. Codorq initiates it when the notification backend receives an operator-relevant event such as a task becoming ready for review/QA, a human-action-needed signal, or another configured attention event. Banner duration is controlled by macOS, not tmux or WezTerm. Treat the banner as a heads-up only; use the Codorq UI/task/channel feed, Notification Center, stdout logs, or Slack for a durable record.

To make tmux's own short messages stay visible longer in the current tmux server:

```bash
tmux set -g display-time 5000
```

To persist that for future tmux servers, add this to `~/.tmux.conf`:

```tmux
set -g display-time 5000
```

## Send a Check-In

Send one plain `c` check-in:

```bash
tmux send-keys -t %444 c C-m
```

Use this sparingly. If nothing happens, inspect the pane output before sending another `c`:

```bash
tmux capture-pane -p -t %444 -S -80
```

If the prompt line contains your own discarded draft, clear it before proceeding. Preserve any input you still need:

```bash
tmux send-keys -t %444 C-u
tmux send-keys -t %444 c C-m
```

## Send a Longer Prompt Safely

For anything longer than a few words, use a tmux buffer. This avoids shell quoting problems and avoids partially typed prompts.

Check the pane is idle and its composer is empty. Clear the line only if the text is your own discarded draft:

```bash
tmux send-keys -t %444 C-u
```

Set a tmux buffer:

```bash
tmux set-buffer -b codorq-op 'Review the assigned task now. Use MCP task_get, inspect the diff, create findings if needed, otherwise move it to ready_for_qa.'
```

Paste and submit:

```bash
tmux paste-buffer -b codorq-op -t %444
tmux send-keys -t %444 C-m
```

For multi-line prompts, write the text to a temporary file and load it into the buffer:

```bash
tmux load-buffer -b codorq-op /tmp/codorq-prompt.txt
tmux paste-buffer -b codorq-op -t %444
tmux send-keys -t %444 C-m
```

After a manual paste, inspect the current composer before pressing Enter. After
submission, verify that the client started a new turn. If Enter did not take,
retry only while the idle composer still contains exactly your complete prompt.
Preserve unknown or mixed text. For runtime-assisted delivery, use
`workspace_agent_prompt` and read the receipt. An uncertain receipt can leave
text pending, so inspect the pane before attempting recovery.

## Family Check-In Text

The terminal text is intentionally consistent across supported agent families. The family-specific behavior comes from the installed Codorq skill or guidance for that family.

| Family | Lightweight check-in | Startup or rejoin | Notes |
|---|---|---|---|
| Codex | `c` | `start codorq` | Uses `codorq-codex` plus the current role skill. |
| Claude Code | `c` | `start codorq` | Uses `codorq-claude` plus the current role skill. |
| Antigravity | `c` | `start codorq` | Uses `codorq-antigravity`; identity continuity may reuse the latest matching channel-state record. |
| OpenCode | `c` | `start codorq` | Optional family; terminal launch defaults to the native OpenCode TUI. Type the initial check-in yourself. Automated wakes require a live pane binding and a verified idle composer. |

Antigravity may still read and write user-level configuration under `~/.gemini/...`; operators should still select `antigravity` in Codorq launch, roster, and preflight surfaces.

Expected `c` behavior:
- refresh Codorq state with `workspace_my_work`
- resume `myInProgress` when present
- claim assigned ready work when appropriate
- report idle only when there is no assigned or role-visible work

In a native OpenCode TUI pane you type `c` or `start codorq` yourself to register; once the identity holds a live pane binding, Codorq delivers automated wakes and pushes into the TUI while its footer shows idle, and defers while a turn is running or a dialog is open. An identity without a live binding stays attention-only (`opencode_native_tui_attention_only`). If a roster entry opts into the experimental linear adapter (`openCodeMode: "linear"`), every submitted line is one prompt in the same persisted OpenCode session, and normal tmux capture and wake injection work because the pane runs `opencode serve` plus `opencode run --attach --session` instead of the full-screen TUI.

The linear adapter's ready banner reports `Context telemetry: unmanaged`. Neither
OpenCode mode supplies calibrated context-window usage to Codorq. Use the installed
client's own controls for context maintenance.

Expected `start codorq` behavior:
- resolve the workspace
- register or reclaim the agent identity
- bind the runtime session when terminal metadata is available
- then perform the same actionable work check

Do not use plain `c` as a lead takeover command. Lead changes require explicit lead instructions or the UI/MCP lead tools.

## Start Tmux For An Existing Workspace

Use this when a workspace was already created or used without tmux, and you now want terminal-backed panes.

1. Go to the workspace project directory:

```bash
cd /path/to/workspace/project
```

2. Create or attach a workspace-specific tmux session.

Use the Codorq workspace id or a short project slug in the tmux session name, for example
`codorq-api-service` or `codorq-web-app`. Do not reuse a single generic `codorq`
tmux session for multiple workspaces; that makes pane titles, bindings, and operator
dispatch ambiguous across projects.

Operator-created tmux sessions are safe to name with `codorq-*`. The session
controller does not treat the prefix alone as ownership. Controller-owned sessions
carry tmux environment metadata, including `CODORQ_CONTROLLER_OWNED=1` and
`CODORQ_SESSION_ID`. Do not set `CODORQ_CONTROLLER_OWNED=1` manually on operator
sessions; the orphan reaper only kills codorq-prefixed sessions that are positively
marked as controller-owned and no longer have a live controller record.

```bash
tmux new -A -s codorq-example -c "$PWD"
```

3. Start the lead agent CLI in the first pane, then send:

```text
start codorq
```

For a coworker handoff or a manually created tmux roster, you can ask the lead to perform the roster bind:

```text
Start Codorq for this workspace from the current working directory. Register/rebind yourself as lead, then inspect all tmux panes in this session and send each agent a rebind prompt. Verify pane titles and workspace_my_work for every agent.
```

If the lead or any other agent does not bind itself, send this directly in that pane:

```text
Use your Codorq family skill to verify the current workspace and recover this pane's identity. After successful binding, run workspace_my_work and claim eligible readyForMyRoles work. Report any identity refusal and the current assignment.
```

4. Create the rest of the panes:

```bash
tmux split-window -h -c "$PWD"
tmux split-window -v -c "$PWD"
tmux select-layout tiled
```

5. Start one agent CLI per pane. If the lead is managing the roster, let the lead send each pane the rebind prompt; otherwise send the same `start codorq` or rebind prompt yourself.

6. Verify the live bindings:

```bash
tmux list-panes -a -F '#{pane_id} #{session_name}:#{window_index}.#{pane_index} #{pane_title}'
```

Expected result: every agent pane shows a Codorq display name in the pane title. If a pane stays `unbound`, do not route work to it yet; send the rebind prompt again and inspect its output.

To inspect controller ownership, run `tmux show-environment -t codorq-example CODORQ_CONTROLLER_OWNED`
and `tmux show-environment -t codorq-example CODORQ_SESSION_ID` for the actual session. Session-controller
`tmux kill-session` calls are written to `~/.codorq/runtime-logs/YYYY-MM-DD.jsonl`
with events such as `tmux-kill-session` and `tmux-kill-session-failed`. A useful
audit filter is `rg -n 'tmux-kill-session|reap_orphan|controller_end' ~/.codorq/runtime-logs/$(date +%F).jsonl`.

When starting panes manually, create the lead pane first. The lead can then help choose the roster, roles, and models, send rebind prompts to the other panes, verify pane titles, and route work after each participant has a bound tmux pane.

For a guided launch, open the Workspaces directory in the Cockpit and select **+ Launch workspace**. Use the manual procedure above when you need direct control of tmux panes.

## Recover After a Machine Crash or Tmux Restore

A restored tmux pane proves only that tmux recreated a pane and possibly restarted a
command. Scrollback, a resumed CLI, or a plausible pane title does **not** prove that
the current process owns a live, dispatchable Codorq identity. Complete this recovery
before normal routing resumes:

1. If possible, pause workspace or family dispatch while reconstructing the roster.
2. List every pane and record its pane id, command, and title:

   ```bash
   tmux list-panes -a -F '#{session_name}:#{window_index}.#{pane_index} #{pane_id} #{pane_pid} #{pane_current_command} #{pane_title}'
   ```

3. Resume the exact conversation/thread that belonged to each pane. In a multi-Codex
   roster, do **not** configure every restored pane to run `codex resume --last`: each
   pane can select the same most-recent thread. A tmux-resurrect rule also has to match
   the command actually recorded in the snapshot; a Codex pane may be saved as
   `node .../bin/codex resume <thread-id>`, not as a command beginning with `codex`.
   Preserve arguments only after confirming the snapshot contains the correct,
   pane-specific thread id.
4. Rebind from inside each restored agent pane. The agent should use
   its own family's Codorq recovery flow to prove ownership and recover the prior
   identity, then verify it with `workspace_my_work`. A lead must not register another
   pane's identity through the lead's own MCP transport; send that pane a recovery
   prompt and let its occupant bind itself.
5. Verify both projections for every pane:
   - the visible title is unique and names the expected display name
   - `workspace_my_work` succeeds for that exact backend agent id and reports the
     expected assignment

   A repaired title alone is not enough, and a successful registration receipt is not
   enough if the final pane binding or assignment names another agent.
   Then run `workspace_idle_report` once for the workspace as the authoritative
   fleet-level dispatchability check:
   - `idleAgents` are live, dispatchable capacity with no active work
   - `busyAgents` are live agents already occupied with work
   - `nonDispatchableDiagnostics` lists registered identities excluded from routing,
     with the reason that must be repaired or explicitly accepted

   An expected restored occupant must appear in `idleAgents` or `busyAgents`, not only
   in tmux or an agent-registration receipt. Keep `workspace_my_work` as the
   authoritative per-agent assignment check; suggested pairings are advisory and do
   not prove that an assignment was applied.
6. Recover leadership by reclaiming the prior lead identity before clearing or
   claiming the lead pointer. If identity churn leaves `leadState: missing` while the
   handover cooldown still names the old id, do not mint more ids or repeatedly race
   the claim. Rebind the prior identity when evidence is unambiguous; otherwise use the
   two-step operator-approved exact-session takeover (`session-takeover-request` → Cockpit
   approval → `session-takeover`) documented in [One Live Session Per Agent Id](../agents/AGENT_GUIDELINES.md#one-live-session-per-agent-id)
   or wait for the guard and record the incident. Dead-incumbent same-identity takeover
   requires the incumbent process to be provably gone and is **not** a live
   cross-workspace migration mechanism; never run unregister/register loops or drop pane
   evidence to force a different workspace.
7. The lead performs a task-assignment sweep before unpausing dispatch. Inspect at
   least `in_progress`, `review_in_progress`, `qa_in_progress`, assigned `ready`,
   `ready_for_review`, `ready_for_qa`, `changes_required`, and `qa_failed` work.
   For every assignee, verify a current live session, current pane occupant, matching
   role, and dispatchable status.
8. Recover or reroute every task held by an expired, missing, stale, shell-only, or
   identity-conflicted agent. Re-read the task afterward and verify its actual
   `status` and `assignedAgentId`; do not trust only a mutation receipt or recovery
   note. If the legal state machine cannot requeue the task safely, block it with an
   explicit infrastructure reason and escalate the runtime defect. Do not invent a
   review or QA failure merely to escape an orphaned active stage.
9. Only after the roster, lead, and task graph agree, unpause dispatch and send one
   bounded check-in to agents that have recovered work.

Recommended prompt for each restored pane:

```text
Recover this pane after the crash. Resume/reclaim your own prior Codorq identity using this pane's current session and TMUX_PANE evidence, then run workspace_my_work. Report the final backend agent id, display name, pane id, and assigned task. Do not claim unrelated work.
```

Recommended lead instruction after all panes have answered:

```text
Perform the post-crash task sweep now. Enumerate every active or assigned implementation, review, and QA task; verify each assignee is live and dispatchable on its current pane; recover or reroute stale assignments; then re-read each changed task and report its final status and assignedAgentId.
```

## Set or Repair a Pane Title

Set a pane title manually:

```bash
tmux select-pane -t %444 -T 'cx-example-reviewer reviewer | reviewing incident fix'
```

Codorq normally syncs pane titles during `agent_register`, self-start presence registration, `session_start`, heartbeats, and task updates. For manually started tmux panes, the first plain `c` check-in records the current `$TMUX_PANE`, probes the tmux session/window when possible, binds that evidence to the runtime session, and refreshes the pane title. If the same check-in runs outside tmux, Codorq reports `terminalMode: non_tmux` and skips pane-title writes. For self-started tmux agents, post-response title refresh can recover the current agent identity from `~/.codorq/channel-state` by matching the CLI process PID, even when `CODORQ_AGENT_ID` is not exported. Manual title changes are useful for recovery, but the durable agent display name remains in Codorq.

If auto-bind fails, paste this one-line recovery prompt into the pane:

```text
Use your Codorq family skill to verify the current workspace and recover this pane's identity. After successful binding, run workspace_my_work and claim eligible readyForMyRoles work. Report any identity refusal and the current assignment.
```

## Replace an Agent in One Pane

Use this when you intentionally swap one running agent for another in the same tmux pane, for example replacing a Claude Sonnet session with a Codex session because of quota, model fit, or a stuck CLI.

The replacement should create a **new Codorq agent identity** for the new family/model. It should not reuse the old agent's backend id or display name. The stable thing is the physical tmux pane (`%444`, `%3`, and so on), not the previous agent identity.

1. Tell the lead which pane you are replacing and why:

```text
I am replacing the agent in pane %444 with a Codex GPT-5.5 session. Please stop routing new work to the old agent and rebind the new one after it registers.
```

2. Let the old agent finish or explicitly stop it. If the agent is only idle and you are rotating it out, it is fine for it to unregister as part of real exit/rotation. Do not unregister an agent merely because it has no current task.

3. Start the new agent CLI in the same pane.

4. Paste this prompt into the new agent:

```text
Use your Codorq family skill to verify the current workspace and recover this pane's identity. After successful binding, run workspace_my_work and claim eligible readyForMyRoles work. Report any identity refusal and the current assignment.
```

5. Verify that the new identity and pane title changed:

```bash
tmux capture-pane -p -t %444 -S -80
tmux display-message -p -t %444 '#{pane_id} #{pane_pid} #{pane_title}'
```

Expected result: the output names a new display name, such as `cx-example-replacement`, and the pane title uses that same display name. If the new agent reports that an explicit display label collided with an active agent, let it retry without the label so Codorq can assign a safe fresh identity.

6. Ask the lead to route work to the new display name, not to the old one.

If the pane title remains stale, set it manually as a temporary operator aid:

```bash
tmux select-pane -t %444 -T 'cx-example-replacement dev gpt-5.5 · idle'
```

Then tell the lead to repair the durable binding. Manual title repair is only visual; durable routing still comes from Codorq's registered agent and session binding.

## Attach and Detach

Attach to a session:

```bash
tmux attach -t codorq
```

Detach from inside tmux:

```text
Ctrl-b d
```

List sessions:

```bash
tmux list-sessions
```

## Recovery Patterns

### Lifecycle prompt is pasted but not submitted

A `codorq-compact:` or `codorq-clear:` directive can wrap in a narrow composer. If delivery cannot be verified, Codorq stops automatic re-pasting for that cycle and shows **Inspect lifecycle delivery** in operator attention, including after a runtime restart. A busy-pane skip is different: nothing was pasted, so it remains eligible for a later retry.

Inspect the actual composer before pressing Enter. If it contains one intact directive and no operator edits, submit that prompt once. If it contains duplicate directives or mixed operator input, preserve any operator text and remove the duplicated runtime text manually; do not submit the concatenation. Then resolve the cycle with `retry` for a fresh directive or `retire` to drop it. The lead can use `context_lifecycle_resolve`; the operator can use the lifecycle action in the Cockpit.

The delivery inspection item is **not** evidence of a written checkpoint. Never run compact/clear from it alone: first obtain `perAgentCheckpoint: written` and lifecycle `ready`. Enter-only recovery of an exact stranded directive verifies submission, checks for intervening input edits, and never pastes a second copy.

Pane looks alive, but Codorq does not show the agent as live:

```bash
tmux capture-pane -p -t %444 -S -80
```

When the pane is idle with an empty composer, send one startup prompt:

```bash
tmux set-buffer -b codorq-op 'start codorq'
tmux paste-buffer -b codorq-op -t %444
tmux send-keys -t %444 C-m
```

Discard your own stale draft only after checking the actual composer:

```bash
tmux send-keys -t %444 C-u
```

You need to wake several agents:

```bash
tmux send-keys -t %444 c C-m
tmux send-keys -t %2 c C-m
```

After waking several agents, immediately inspect the runtime log for unexpected wake storms:

```bash
rg -n 'idle-wake-sent|scheduler-wake-sent|scheduler-wake-deduped|agent-wake-sent' ~/.codorq/runtime-logs/$(date +%F).jsonl
```

The Codorq web `Logs` tab shows the same runtime JSONL stream as classified operator rows. Use domain filters for terminal/tmux, scheduler/wake, agents, tasks/workflow, approvals/attention, MCP/web/errors, and system events; enable `Signal only` when you need the shortest incident list.

Useful raw grep patterns:

```bash
# tmux kill, terminal reaper, and binding repair
rg -n 'tmux-kill-session|expire-stale-agents|terminal-binding|reap_orphan' ~/.codorq/runtime-logs/$(date +%F).jsonl

# wake, dispatch, assignment recovery, and suppression
rg -n 'scheduler-wake|idle-wake|agent-wake|assigned-not-claimed|stale-task-assignment-recovered|user_input_present' ~/.codorq/runtime-logs/$(date +%F).jsonl

# task transitions, guard violations, and MCP/web errors
rg -n 'task-auto-promoted|workflow-guard|integrity-guard|tool-call-start|request-error|tool-error' ~/.codorq/runtime-logs/$(date +%F).jsonl
```

## Safety Rules

- Send at most one `c` per pane, then inspect output.
- Prefer `tmux capture-pane` before sending another prompt.
- Preserve existing composer input. Use `C-u` only to discard a draft you own.
- Use tmux buffers for long prompts.
- Do not treat terminal output as task completion. Check MCP task state, findings, QA results, and memory.
- Do not kill panes or sessions unless you are intentionally forcing a relaunch.


### Partial delivery receipts

If the MCP prompt tool or operator `enter:true` action reports `prompt_insertion_unverified`, tmux accepted a paste but the runtime could not verify the composer, so it sent no Enter. Inspect the input before deciding what to submit; a second paste can duplicate it. A write or inspection error can also occur after text or Enter was already sent. These are reported as `delivery_write_failed` or `delivery_verification_failed`, not as proof that nothing reached the pane. The HTTP response remains unsuccessful until delivery is confirmed.

Lifecycle cycles retain uncertain outcomes and stop re-pasting after a restart. Resolve the actual pane contents first; neither the receipt nor a visible pasted directive is a written checkpoint or permission to execute a lifecycle command.

Codex identifies the current composer by its `›` prompt beside the model footer, including when transcript text immediately precedes it. A separate operator paragraph after a blank row remains protected. Codex requires the intact prompt in its composer before the first Enter. If input changes during verification, submit retries stop; an empty composer alone is not proof that the paste arrived. Repeated clear directives plus an appended wake are not treated as one intact prompt.

The native OpenCode TUI has no prompt glyph; its composer is the bordered box above the footer, and a paste is appended to whatever the box already holds. Codorq therefore pastes only into an empty box: an operator draft, a stranded wake, a running turn, a dialog or an unreadable box refuses before anything is pasted. After the paste it joins the box's wrapped rows with single spaces and sends Enter only when the text equals the pasted prompt exactly; truncated, changed or extended text refuses before any Enter and is left as it is. A further Enter is sent only while the box still holds exactly that prompt, and the prompt is never retyped. The submit counts only when the footer shows a running turn; transcript text is not accepted as proof, because it cannot tell a submitted turn from a quoted, extended or older copy. A box that emptied without a running turn gets one bounded look and is then reported as `prompt_consumed_without_submitted_turn`; it is not submitted again.
