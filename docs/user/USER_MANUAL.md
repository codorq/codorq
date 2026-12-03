# Codorq User Manual

This manual is for human operators who use the Codorq web application to coordinate work across agents and projects.

It focuses on using the app, not developing Codorq itself.

## First Agent Launch {#first-agent-launch}

After the shared Codorq runtime is running, follow the [Quick Start](QUICK_START.md) to configure clients and launch your lead, developer, reviewer, and QA agents as separate identities. For a manual Codex launch, open a tmux pane in the project directory and run:

```bash
codex --no-daemon
```

Use this for every manual Codex pane, including the first. Managed launches add the flag automatically. Codorq's `npm run up` runtime is separate from the Codex daemon. The flag alone does not prove pane ownership or fix Computer Use/MCP binding; follow the normal verified identity/check-in flow. See [Codex daemon guidance](CONFIGURATION.md#codex-notify-and-the-shared-app-server-daemon).

Agent roles: for Claude Code, set them on the launch command, for example:

```bash
CODORQ_AGENT_ROLES=lead,dev claude
CODORQ_AGENT_ROLES=dev,reviewer,qa claude
```

These lines show the syntax for several roles on one identity. For independent review and QA, as in the Quick Start, give lead, developer, reviewer, and QA to separate identities: an identity does not review or verify its own work unless a recorded exception allows it. Separate identities can all use the same agent family.

The prefix applies to that one launch; `export CODORQ_AGENT_ROLES=...` applies to every later launch from the same shell. The SessionStart hook registers with exactly that set, and when it reclaims the pane's existing identity the set replaces the stored roles instead of adding to them. For Codex, name the roles in the first check-in instead, for example `c as dev,reviewer`; Codex reads `CODORQ_AGENT_ROLES` only through its notify path, together with `CODORQ_WORKSPACE_ID` (see [Codex daemon guidance](CONFIGURATION.md#codex-notify-and-the-shared-app-server-daemon)). Roles never prove identity: `lead` does not claim the workspace lead (that still takes `workspace_claim_lead`) and does not let a pane take over another agent's identity or session.

## What The App Is {#what-the-app-is}

Codorq is a local runtime that coordinates the coding agent CLIs you already use (Codex, Claude Code, and Antigravity) as one team. Agents connect over MCP. A workspace lead breaks the plan into tasks, agents take work by role and hand it on, and a different agent reviews and verifies each change. The app is where you see that work and make the decisions that stay with you.

Inside the app you manage:
- workspaces
- lead assignment
- tasks
- review findings
- QA results
- workspace channels
- durable memory

The main operational screen is the selected workspace. Pick it with the header `Workspace`
switcher: `All workspaces` and each selected workspace open the same Cockpit with different scope.
The separate **Group** switcher filters explicit managed workspace membership; **Namespace** stays in Settings. The
left navigation has **Cockpit** (Cockpit, Metrics, Health), **Work** (Workspaces, Tasks, Plans),
**Agents** (Roster, Messages), **Observability** (Events, Timeline, Logs), **Settings**, **Help** and
**Knowledge** (Memory explorer). **Tasks** has List, Board, Releases and Review & QA views; the Board
shows the task flow lanes. With a workspace selected, its views (`Memory & briefs`, `Conversation`,
`Control`) stay separate from these scoped Cockpit destinations. Every entry is a link that can be
reloaded, bookmarked or opened in a new tab.

For the operator workflow for substantial new work, see [Summary Task Workflow Gate](#summary-task-workflow-gate).

## Main Views

### Cockpit {#cockpit-home}

The Cockpit (`#home`) is the single operator entry. Select All workspaces, a managed Group, a workspace or a release to scope the same progress, decision and current-work bands. Workspace selection opens `?workspaceId=<id>#home`; explicit `release=all` survives reload. Old `#workspaces/<id>` and `/overview` links redirect here, preserving the route's workspace and query filters.

Start with progress, resolve **Needs you** decisions, then open the relevant task. **Metrics** and **Task flow** are focused Cockpit views. **Observability** gathers Events, Timeline and Logs. Detailed metrics, full history and configuration stay off the default Cockpit. The main navigation is the only Cockpit/Metrics switcher: it marks the current page on `#home/metrics`, and focused Cockpit views keep their breadcrumb and their back link to Cockpit. Scope is carried by the query, and stays intact on subview clicks, Back/Forward and reload. Managed Group results are member workspaces within the current namespace. A missing or archived Group shows an explicit unavailable state. Choosing a Group clears workspace/release selection; choosing a workspace focuses that workspace. Group decision history is filtered within each loaded namespace page, with page coverage labelled explicitly.

The Cockpit is structured into five bounded bands:
- **Needs you**: Operator decisions and clarifications only. An operator item is a decision only
  when the required actor is verified at read time and the decision is stated by a structured
  field; prose alone yields a clarification, never a guessed urgent decision. Items leave this
  classification only when their task is unblocked, their approval is decided, or a structured
  decision replaces the prose. `View all` opens `#home/needs-you`.
- **Stalled claims**: Active claims (`in_progress`, `review_in_progress`, `qa_in_progress`) on
  executable leaves that lack fresh evidence inside the workspace evidence window. `View all` opens
  Tasks filtered by `taskExecution=stalled`.
- **Executing now**: Claims with task-linked evidence inside the workspace evidence window. `View
  all` opens Tasks filtered by `taskExecution=executing`.
- **Progress**: Without a selected workspace, progress across workspaces (`View all` opens
  `#home/progress`). With one selected, the release flow for the selected release scope and its
  delivery figures: delivery-proven, recorded complete and delivery unverified.
- **Lead**: The selected workspace's lead and lead state in one line, with lead-owned items
  collapsed under *Lead is handling* (`View all` opens `#home/lead-queue`) and a link to the
  operator ↔ lead conversation.

Each band's full list is its own page, so `View all`, reload and Back all work. Every full-list
page has a `← Cockpit` link back.

**Wake delivery stalled** marks assigned work whose wakes keep being refused. It appears after at
least three refused attempts spanning ten minutes or more, which is past the normal retry cadence.
Each item shows one episode for one task and agent: the agent, its pane when known, the refusal
reason, the number of attempts, and when the episode began and last retried. It never shows prompt
text. A refusal that needs a person at the terminal, such as an unverifiable composer, appears
under **Needs you** with the action to take. Refusals the runtime works off itself, such as a
pending compact or clear, stay under *Lead is handling*. A busy pane or an operator draft never
counts as an attempt. A paused or draining workspace, an operator hold or family pause covering the
agent, a paused agent, a held task and a provider capacity pause keep it quiet, also when they
start after the episode began. The item resolves
when the agent checks in, claims the task or is replaced, or the task is cancelled. A later
refusal starts a new episode. The episode is stored with the task, so it survives a runtime
restart.

#### Needs you {#cockpit-needs-you}

`#home/needs-you` lists every operator decision and clarification from the Needs you band. Under
an active release scope it shows only items tied to tasks in that release. A linked approval
(`approvalId` in the URL) is loaded on its own and stays visible under any release scope, marked
workspace-wide, even while the workspace task graph is still loading or has failed; the scope error
then names the request that failed (Workspace, Task graph, Agent families or Attention). The full
pending-approval list waits for the release scope, except under an explicit All releases scope.

#### Release status report

The Progress band includes a bounded **Release status** report for the selected workspace, release or managed Group. It counts executable leaves separately from summaries and containers, with lanes for In progress, Ready for review, Ready for QA, Ready for development, Changes required and Holds / planning. Each nonempty lane shows one task, its current readable assignee (or Unassigned) and the next step. **Full report in Metrics** opens the same scope, with expandable full lane lists and exact task links. Empty lanes have no redundant actions.

`done` includes legacy completion; `tested` means QA passed and delivery is pending. The report separates **recorded main inclusion** from **complete delivery receipts**. A matching candidate and accepted-QA integration receipt can show a tested task as **integrated, awaiting remaining gates**; its task link lists the missing policy gates (such as push or CI), cleanup and lead closure. **Integration unverified** means a matching receipt is absent or inconsistent; it does not prove the source is absent from main. Old completion records without complete delivery proof remain separate, and declared local/non-repository completions are identified without inventing Git gates. Candidate-bound historical deployment receipts are counted separately. Neither these receipts nor task statuses verify the currently installed main or live version. Current runtime, inherited Group, workspace and family controls appear with their actual scope and the responsible operator or lead/runtime action. Ended and expired timed holds are omitted. Family pause “until” notes remain active when the runtime does not enforce expiry; the report labels this explicitly. Agent identity, transport and capacity holds appear separately and do not establish a release-wide blocker. Historical checkpoint notes never become active holds. Failed current hold feeds show unavailable data, or retain the last successful report with a stale warning and Retry. **Needs you** and **Lead is handling** retain their separate decision queues.

The report labels its refresh time. Loading and errors never become zero counts. If a refresh fails, the last successful report stays visible with a stale-data notice and Retry. Workspace/release/Group selection and task links preserve the exact URL scope through Back, reload and new tabs.

#### Lead is handling {#cockpit-lead-queue}

`#home/lead-queue` lists the items the workspace lead is handling, the full list behind the Lead
band's *Lead is handling* section.

#### Operator feed {#cockpit-feed}

`#home/feed` shows the operator feed: active alerts with their severity, and the history of earlier
alerts. Older alerts for the same task and cause are kept in history.

Taskless technical notices stay in history unless they include an explained operator action with
a labeled, supported destination or an unresolved approval. Audience labels and alarming wording alone do
not make a notice an operator decision. Integrity refusals and unknown high-severity incidents
remain visible conservatively; resolved requests and routine notices keep their audit evidence.

#### Operator ↔ lead conversation {#cockpit-conversation}

`#home/conversation` shows the conversation between you and the selected workspace's lead. It needs
a selected workspace; without one the page asks you to select a workspace.

#### Metrics across workspaces {#cockpit-progress}

`#home/metrics` compares progress across All workspaces or a managed Group, and shows detailed metrics for a selected workspace. Unscoped `#home/board` reuses the current flow-stage comparison and scoped drilldowns; a selected workspace shows its existing task lanes. The older `#home/progress` page remains compatible and compares progress across all workspaces or the selected managed Group. With a workspace selected, the page offers
`Show all workspaces` instead.

### Observability

#### Events {#cockpit-activity}

`#events` shows scoped runtime events, newest first, split into fresh and earlier events. Selecting an event opens its task. The old `#home/activity` and `#cockpit/activity` links redirect here while preserving query scope and browser history.

**Technical channel history** is read-only and preserves original messages, senders and timestamps, including historical integrity alerts. Select a topic, refresh or page through records. Scope filtering applies to each loaded history page; an empty page does not establish that the entire history is empty. Reading history does not dismiss or resolve incidents. Only current unresolved items with an explicit operator action or explanation belong in Cockpit Needs you.

**Timeline** (`#live`) combines recent memory, task and channel entries. **Logs** (`#logs`) provides runtime diagnostics. These remain distinct observation views.

### Workspaces {#work-workspaces}

Without a selected workspace, `Workspaces` (`#workspaces`) is a directory: one row per workspace
with its status, lead state and task counts, plus `+ Launch workspace`. A link to a workspace that
is not available in the current namespace falls back with a notice: Cockpit aliases open All workspaces, while workspace management routes open the directory.

With a workspace selected, the navigation shows three workspace views: Memory & briefs, Conversation and Control. Metrics and Health belong to Cockpit and the task flow board to Tasks. Older workspace links redirect as described below:

#### Legacy Workspace Overview {#workspace-overview}

Old `#workspaces/<id>` and `#workspaces/<id>/overview` links now open that workspace's Cockpit. This anchor remains available for older manual links.

#### Workspace Metrics {#workspace-metrics}

`Metrics` (`?workspaceId=<id>#home/metrics`, with `#workspaces/<id>/metrics` retained as an alias) follows the workspace release selector and has three content views. `metricsView=overview|delivery|flow` in the query preserves the view on reload and Back/Forward, alongside workspace, group, release and activity-window state.

- **Overview** starts with recorded-complete X/Y, the existing rounded-down percentage and remaining tasks. Cancelled tasks and containers are excluded after leaf detection over the full graph. Only `done` is complete; **tested, awaiting delivery** remains in the remaining count. Empty scopes show “No tasks in this scope” without a percentage; unavailable data is never zero. Completion, remaining, tested, blocked and review/QA links open the counted executable leaves, clearing inherited list filters that could hide rows. Activity counts without an exact evidence-filtered destination are plain figures. Live agents are workspace-wide.
- **Delivery** separates recorded Git receipts, legitimate local/non-Git completion and other completion records missing full delivery evidence. Expand the full stage lists, candidate-bound receipts and retained-source details here. Historical main inclusions and deployments do not establish the current running or deployed version. Cockpit's **Full report in Metrics** opens this view directly.
- **Flow & quality** shows existing completion-cycle median/p90 and review/QA first-pass rates with visible sample counts, exclusions and the exact seven-day window. Definitions are available through keyboard-accessible disclosures.

The **Completion estimate** states an unavailable or blocked reason. Cycle duration, live agents and heartbeats do not establish throughput or a finish date. When all tasks are recorded complete, delivery verification remains separate. No numeric forecast is calculated.

Current holds, operator decisions, failed resources and stale-data notices remain visible across the views. **Refresh task data** uses the existing workspace refresh path; task, findings and delivery timestamps remain separate. If refresh fails, the last successful snapshot for the same workspace and namespace stays visible with a stale-data warning and retry; a failed initial load without that snapshot stays unavailable. No additional polling loop is introduced. Arrow keys, Home and End select between the three tabs. Activating the already selected tab adds no history entry, so Back returns to the previous view in one step; narrow screens wrap rows using the current theme and type sizes. Lead decisions and signals are linked to Cockpit activity rather than repeated below Metrics. Actual keyboard, mobile and zoom validation is part of implementation QA.

#### Workspace Task flow {#workspace-board}

`Task flow` (`?workspaceId=<id>#home/board`, with `#workspaces/<id>/board` retained as an alias) groups the workspace's tasks into seven lanes:

| Lane | Statuses |
| --- | --- |
| Backlog | `draft`, `ready` |
| In progress | `in_progress` |
| Blocked | `blocked` |
| Review | `ready_for_review`, `review_in_progress`, `changes_required` |
| QA | `ready_for_qa`, `qa_in_progress`, `qa_failed` |
| Integration | `tested` (QA-passed Git work awaiting integration) |
| Completed | `done`, `cancelled` |

Task flow has no implicit selected-task planning gate. Open a named task to inspect its own detail; task planning and delivery controls belong to that explicit task scope. Each lane can be collapsed or expanded. Open a task to inspect or change its status, or drag it onto
an exact status inside a lane; only statuses the task may move to accept the drop.

#### Workspace Roster {#workspace-roster}

`Agents → Roster` (`#agents`) is the single roster for all workspaces or the selected workspace.
The legacy `#workspaces/<id>/roster` link opens that workspace at `#agents`, replacing the old
URL without an extra history entry. In a selected workspace, the same page preserves agent
onboarding, lead assignment and history, terminal sessions and the expected roster.
Choose an explicit summary task to inspect its expected roles and current phase; the
`rosterSummary` query preserves that choice on reload. Agent management in Control and
per-agent conversation links remain available.

#### Workspace Memory {#workspace-memory}

`Memory` (`#workspaces/<id>/memory`) shows the workspace's durable memory and briefs, its living
brief and its workspace paths.

#### Workspace Conversation

`Conversation` (`#workspaces/<id>/conversation`) shows the conversation between you and the
workspace's lead. Both your turns and the lead’s replies are shown; runtime wakes and system instructions are excluded. The capture timestamp and latest message timestamp describe the source you opened. A private QA server can show an older snapshot than the shared runtime.

The view refreshes while you read. Scrolling up freezes your position; **Jump to latest** returns to following new messages. Search and **Load older messages** stay within the selected workspace and group. Switching either starts a new transcript.

**Older messages withheld** marks a history gap whose redaction cannot be verified. **Acknowledge notice** collapses that notice in this browser profile for this workspace and group. The **History gap · acknowledged** details remain accessible and let you show it again. A materially changed interval appears as a new notice. Acknowledgement neither deletes messages nor reveals withheld content. If browser storage is unavailable, the notice stays visible with an error.

Captured PNG, JPEG and GIF attachments appear as thumbnails in message order. Select **Preview image** to open a larger view; **Close**, Escape or the backdrop closes it and returns focus to the thumbnail. Surrounding text remains readable. Missing, expired or unsupported images appear as **Image from clipboard — preview unavailable.** Local source paths and attachment names are not displayed or opened.

Capture requires a structured native image block containing inline raster data or a validated local reference. A path pasted into prose or an XML wrapper alone cannot authorize a file read. Older messages can gain a preview only when an exact source replay still supplies that structured reference. The image limits are eight per message, 8 MiB each and 40 million pixels. Copies belong to the captured message's workspace, namespace and conversation lineage; deletion and retention remove them with the message. Message text is redacted before storage. Raster bytes are preserved as supplied, without OCR or pixel redaction.

#### Workspace Control {#workspace-control}

`Control` (`#workspaces/<id>/control`) holds the workspace actions, the wake cadence settings and
workspace management controls. Recorded technical channel history belongs in **Observability → Events**; Control has no history feed or message composer.

The controls use one left-aligned content column. Each wake interval has its own label, help button and effective-threshold explanation. **Enable lead recovery** is a separate checkbox; turning it off disables the recovery interval input. Use **Save Wake Settings** to persist changes for the selected workspace.

### Counts and their scope

The Workspaces directory, the workspace Metrics rows, the Progress band and the Cockpit use one
definition for each count, so the same scope gives the same number everywhere:

| Count | Definition |
|---|---|
| Tasks | Executable leaves: tasks that are not summaries or containers, excluding cancelled ones (reported separately as "cancelled leaves are not counted") |
| Blocked, In review / QA | Executable leaves in that status |
| Executing, Stalled | Executable leaves with an active claim, classified by task-linked evidence within the workspace's evidence window |
| Open findings | Actionable open review findings |
| Live agents | Active agents whose session reported a heartbeat in the last 10 minutes |

Scope: the directory and the Cockpit workspace table count the whole workspace (all releases,
labelled **all releases**). Metrics, the workspace bands and Progress count the selected
release; the Cockpit and Metrics share the remembered release choice. A count that does not
follow the selected release says so, for example **Live agents · workspace-wide**. Under a release
filter, **Needs you** still lists decisions tied to no task, labelled **Workspace-wide**; only
decisions on tasks of other releases are left out, and the band says how many.

### Timeline {#activity-timeline}

Use this for a merged timeline of task, memory, and channel activity (`#live`).

### Tasks {#work-tasks}

Use this as the searchable task inventory (`Work → Tasks`, `#tasks`), with task graph and event
inspection. It follows the selected workspace and is useful when you want more raw detail than the
Board.

#### Task detail {#task-detail}

Opening a task (`#tasks/<id>`) shows its detail page with a breadcrumb back to the list, its parent
task when it has one, and `Copy link`.

Independent review and QA are the default. To deliberately accept an agent’s prior participation,
expand **Explicit review or QA exception** in task detail, choose the named stage agent, enter a
reason and select **Authorize exception and assign**. This applies only to the currently queued
review or QA stage and candidate commit. The page records issuer, time, reason and candidate,
and labels verification as **not independent**. **Revoke exception** removes the authorization;
a candidate change or rework needs a fresh grant. A routine assignment is not authorization.
The action requires a queued stage, candidate commit, live stage-role agent and reason;
identity, capability, holds, valid transitions and current-round QA evidence still apply.

#### Filtering {#tasks-triage}

The filters are kept in the URL, so a filtered list can be shared or reloaded:
- Search text (`taskQuery`)
- Statuses (`taskStatus`)
- Priority (`taskPriority`) and complexity (`taskComplexity`)
- Agent (`taskAgent`) and assignment (`taskAssignment=assigned|unassigned`)
- Blocked and blocking tasks (`taskBlocked`, `taskBlocking`)
- Execution state (`taskExecution=executing|stalled`)
- Leaf tasks only (`taskRows=leaves`)
- Tags (`taskTags`, `taskExcludeTags`) and a time range (`taskTimeField`, `taskTimeRange`)

#### Releases mode {#tasks-releases}

Releases mode groups tasks by release. Its filter is the `release` URL parameter: a release id,
`backlog` for tasks without a release, or no value for all releases (`?release=<id>#tasks`).

Choose **Release** beside the workspace picker: All releases, Backlog, or a named release.
The selected scope's full name, state and executable-leaf progress appear above a full-width
list. Scope choices survive reload and are remembered per workspace; Back/Forward restores
scope and the Triage/Releases view. The **Manage releases** button opens a modal panel for
ordering, execution mode and showing cancelled releases. Mode changes require an in-app
confirmation. Close or Escape returns focus to Manage releases. Released and cancelled
releases retain their history without offering execution-mode edits.

In the release tree, the summary names its release once; descendants inherit it. Child rows keep
`via <parent>` for deeper chains. Hover or focus a task title to inspect its release origin.
A differing stored child release is labelled separately from the effective summary release.
A filtered row whose parent is outside the view keeps its parent reference and stored release.

### Review and QA {#work-review}

**Tasks → Review & QA** (`#tasks/review`; the older `#review` link redirects there) lists the tasks waiting in each review and QA queue.

### Plans {#work-plans}

`Plans` (`#plans`, also reached from the legacy `#executions`) lists execution plans. A plan
detail shows its agent slots and runs, and a form creates a new plan.

### Agents {#agents-roster}

`Agents → Roster` (`#agents`) shows the agent roster and the agents needing operator attention.
The shared workspace picker scopes this same page. Selected workspaces also expose their
onboarding, terminal and lead controls below the roster; there is no second Roster sidebar entry.

#### Agent conversation {#agents-conversation}

`#agents/conversation/<id>` shows the conversation transcript of one agent.

### Messages {#agents-messages}

Use this for the operator-to-agent inbox and workspace communication threads (`#messages`, legacy
`#channels`). Its secondary **Transport config** view holds transport-level channel inspection and
manual channel operations.

### Memory explorer {#work-memory}

`Work` > `Memory explorer` (`#memory`) inspects durable memory across the active namespace: every workspace plus global memory, with an optional workspace filter. A workspace’s living brief is under `Memory & briefs` (`#workspaces/<id>/memory`).

### Logs {#activity-logs}

Use this to inspect structured runtime logs from the local Codorq process (`#logs`).

The `Logs` tab is the fastest place to debug:
- web request flow
- workspace brief and role brief generation
- workspace consistency checks
- execution scheduler activity

The log view shows newest entries first and supports:
- free-text search
- level filter
- component filter

### Automatic Worker And Lead Wakes

Codorq has two routine wake paths. A **worker wake scan** runs on the scheduler tick and looks for actionable work that can be routed to an idle, eligible, bound worker. A **lead wake** can follow a workspace event or a scheduled idle-supervision period. The lead schedule records each due period independently of task-state fingerprints; due periods coalesce into one pending intent rather than building a backlog.

The process scheduler tick defaults to every 2 minutes (`CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS=120000`); setting it to `0` stops periodic scans and supervision checks while event-triggered wakes remain available. Each workspace can set `workerWakeIntervalSec` (default 240 seconds, minimum 240) and `leadWakeIntervalSec` (default 120 seconds, minimum 120). The worker setting spaces routine idle scans; the lead setting is the quiet-time period between durable idle-supervision intents. A separate lightweight dispatcher checks lead deadlines every 10 seconds, so full workspace scans cannot delay a configured check by more than 10 seconds. The first due period triggers a check even when task state is unchanged; a confirmed event wake, verified bound work activity, or verified lead check-in restarts the quiet period. Transport keepalives and failed, busy, or coalesced delivery attempts do not. If two periods pass without genuine activity, the runtime forces a lead check past semantic deduplication and no-op backoff. It still respects workspace and agent holds, exact-session identity, occupied panes and operator input, and it does not duplicate an unacknowledged prompt until that prompt is 20 minutes old (`CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS`). Then the runtime redelivers it once, under the same guards. If the redelivered wake is also left unacknowledged for that long, you get one high-severity notification naming the lead and its pane, and the runtime waits for a verified check-in. A forced check that remains blocked creates visible operator attention. The lead's 2-second debounce continues to coalesce rapid events; event-triggered no-op backoff remains separate from the supervision schedule.

A worker whose live session has just been established or safely recovered gets a catch-up scan inside the worker interval. A failed assignment compare-and-swap or deferred terminal delivery retains that opportunity; retries are spaced by at least 30 seconds and still depend on scheduler ticks, eligibility and terminal safety. Only a successful work wake consumes the opportunity. Overlapping scans for the same workspace do not produce extra attempts.

Lead events include task and workflow changes that need supervision, capacity or backlog checkpoints, work-conservation stalls, and completed delivery milestones that have not reached the lead. The periodic tick also checks for lead-action stalls and capacity/runway changes, so supervision does not depend on a new task event. The milestone-recovery check defaults to every 5 minutes and retries only an undelivered completion milestone; it is a throttle on the existing scheduler tick, not another timer.

When an executable task has no eligible worker for its current stage, the scheduler records a durable lead-channel notice with the task title, required role, refusal reasons, and next action. This includes cases where the lead is the only reviewer: the lead receives coordination attention but is never auto-claimed as the worker, and separation-of-duties rules still apply. An agent-local `waiting_for_human` state does not hide this notice. Terminal delivery still honors genuine approval waits, occupied composers, workspace pause/drain, release holds, and normal cooldowns; an unresolved refusal is reconsidered on later scheduler ticks, and the notice is marked resolved when the task is assigned, held, blocked, or closed.

`CODORQ_SCHEDULER_DISABLED` defaults to `false`, so the scheduler is enabled. Set it to `true` to disable scheduler wakes and idle-wake ticks process-wide; changing this environment variable requires a runtime restart. Workspace settings are stored with the workspace and take effect on the next tick without a restart. The `routineWorkerWakeEnabled` and `routineLeadWakeEnabled` workspace switches default to enabled and quiet their respective routine deliveries when set to false. Disabling routine worker delivery still allows an urgent P0 assignment; disabling routine lead delivery does not block a direct assignment wake. Paused or draining workspaces do not receive routine wakes.

A worker needs concrete assigned, in-progress, recoverable, or role-routable work before a wake is useful. A worker already occupied with task work is left alone. Paused agents or families, quota blocks, stale or duplicate identities, missing or ambiguous terminal bindings, and workspaces paused or draining can hold or suppress delivery. Before injecting into a terminal, Codorq checks for operator text and rechecks shortly before sending; `user_input_present` means it deferred to protect what the operator is typing. Busy panes are not interrupted. Cooldown, duplicate-prompt, and unchanged-actionable-state checks also prevent repeat injections.

Context percentage policy does not block lead or general wake delivery, at either the advisory soft threshold or `hardPct`. Context lifecycle may independently issue a compact directive; when context is high, an optional checkpoint or operator-assisted compaction can help, while native automatic compaction remains available. Genuine busy/compacting panes, operator input, paused workspaces, identity checks, and cooldown still govern wake delivery. Pending lead attention retries after transient delivery refusals when those guards clear.

Capacity runway is proactive: each live worker in a lane, including workers already busy, contributes to its ready-work threshold, with the configured minimum as a floor. A short lane can warn while workers are still finishing their current slices, before their next queue is empty. An unchanged runway picture produces one lead-channel warning rather than one warning per scan.

Treat the delivery evidence as three separate states:

- A **channel attention message** is durable workspace communication. It can be recorded when a pane is busy or when an agent has no terminal prompt path; by itself it does not prove terminal text was sent.
- A **sent/injected wake** means the runtime delivered a prompt to the bound terminal. It does not prove the agent consumed it.
- An **acknowledged wake** requires an identity-bearing agent action, such as `workspace_my_work`, `task_update`, or `task_activity_ping`. A heartbeat only proves the process is alive. The default acknowledgement timeout is 30 seconds; expired unacknowledged deliveries are retried up to five times, then automated redelivery stops and the lead/operator is alerted.

Antigravity running-command rows below the composer count as busy even after the agent's turn ends.
If a command starts between paste and submit, the wake remains `inserted_unsubmitted` and a durable
lead message records it. While the same runtime process is running, a later tick can submit that
exact, unedited prompt once at native idle without another paste, after rechecking the live identity
and Antigravity process. Current executable work and release ownership must still permit delivery;
an empty or unreadable queue leaves the prompt untouched and informs the lead. Recovery can proceed
once eligible work returns. The runtime checks the binding and session again after reading
eligibility; an intervening rotation or unreadable identity proof leaves the composer untouched.
Operator edits, identity changes, or an unverified submit stop recovery.
After a runtime restart, use the durable lead message to inspect the binding and composer; retained
in-memory ownership cannot authorize an automatic Enter. Do not clear operator input to force a wake.

For a quiet or delayed wake, open **Logs** and search for `scheduler-wake`, `idle-wake`, `agent-wake`, or `assigned-not-claimed`. A `skipped` row gives the reason, such as `no actionable work`, `user_input_present`, cooldown, paused, or no terminal control. `idle-wake-phase-started` and `idle-wake-phase-finished` identify slow scheduler phases; `idle-wake-overlap-skipped` means the prior scan was still running. Check the workspace and agent status, actionable task assignment/role, pause and quota flags, and current pane binding. If input is present, finish or clear it and let a later scan run, or type `c` from the correct pane when you want an immediate check-in. Do not press Enter on an unexpected prompt or register a duplicate identity to force delivery.

For environment defaults, detailed scheduler settings, and workspace cadence fields, see [Runtime Scheduler configuration](CONFIGURATION.md#runtime-scheduler). To tune wake and recovery timing for an installation, use the [orchestration timing reference](CONFIGURATION.md#orchestration-timing-reference): it lists which settings apply live and which need a restart, gives example quieter and tighter profiles, and names the limits that stay fixed. The 120-second lead and 240-second worker floors and the 30x lead backoff cap are installation settings (`CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS`, `CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS`, `CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER`), and the workspace settings show the floors the running installation uses. The [Quick Start wake notes](QUICK_START.md#6-pause-resume-and-automated-wakes) link here for the full explanation.

### Help {#help}

**Help** (`#help`, or the Help link in the header) lists the guides this installation ships, grouped as Getting started, Using Codorq, Agents and wakes, Troubleshooting and the release notes for the running version. Each guide opens in a new tab straight from the installed package, so the links match the version you run; Markdown guides open as plain text. Only these shipped documents are served under `/docs/`.

### Settings {#admin-overview}

Use this tab for operator-level actions and runtime configuration. A row of section links at the
top opens one section at a time, and each section has its own link that can be bookmarked or
shared. Unsaved edits in one section are kept while you look at another.

| Section | Link | What it holds |
|---|---|---|
| Overview | `#admin` | One line per section, linking to it |
| Context policy | `#admin/context-policy` | Workspace default thresholds, per-family overrides (one family tab at a time, marked when overridden) and open lifecycle cycles |
| Agent families | `#admin/families` | Global and per-workspace autonomous availability per agent family |
| Workspaces | `#admin/workspaces` | Active and archived workspaces, the impact summary before archiving, and creating a workspace without launching agents |
| Namespaces | `#admin/namespaces` | The Settings **Namespace** value and discovered storage partitions |
| Workspace groups | `#admin/groups` | Managed groups, audited membership and archive/restore |
| Agent skills | `#admin/skills` | Install or uninstall repository skills per agent family |
| Diagnostics | `#admin/diagnostics` | Preview and export a sanitized diagnostics bundle |
| Runtime config | `#admin/runtime` | Database, storage paths, automatic agent names, agent live TTL, Jira In Progress sync and operator notifications |
| Capability matrix | `#admin/capabilities` | Capability tier per agent family and model |
| Execution environment | `#admin/execution-environment` | Preflight checks for this machine and each agent CLI |

To create a workspace and launch its agents, use **+ Launch workspace** in the Workspaces
directory. **Settings → Workspaces → Workspaces** only registers a workspace without starting agents. The theme
is set in **Settings** in the header.

#### Choose automatic agent names {#automatic-agent-names}

Open **Settings → System → Runtime → Automatic agent names** to choose your own ordered list, such as sage, willow and cedar. Enter one name per line. The preview shows example labels and the allocation order. **Save names** persists the list; **Reset name list** returns the editor to Alpha/Beta/Gamma defaults and requires Save to apply it. The info button explains valid names and when changes take effect.

Names use lowercase English letters and digits, start with a letter and have at most 32 characters. Use 1–128 unique names; spaces, punctuation and the reserved name `lead` are not supported. A new automatic agent takes the first available name in its workspace, across all families. If the pool is full, numbers are used. Changes apply on the next new registration, with no restart. Existing and resumed agents keep their names, IDs, tasks, conversations and pane bindings. See [Automatic agent names](CONFIGURATION.md#automatic-agent-names) for the file format and recovery from invalid configuration.
#### Workspaces {#admin-workspaces}

`#admin/workspaces/workspaces`: Register, archive and restore workspaces. Launch agents from the Workspaces directory.

#### Agent availability {#admin-families}

`#admin/agents/families`: Configure global and workspace agent family availability and inheritance.

#### Context policy {#admin-context-policy}

`#admin/policies/context-policy`: Configure workspace and family context lifecycle thresholds and inspect open cycles.

Use Apply context mode to all workspaces to choose Automatic, Manual or Off for every existing workspace in the displayed namespace, across all groups and statuses including paused and archived. The affected count and Mixed summary are independent of the selected workspace. Only Apply writes; choosing a mode or refreshing the summary does not. Save or explicitly discard individual drafts first. Per-workspace editing remains available after reconciliation.

The bulk action replaces workspace and existing explicit family modes while preserving thresholds, hard-wall flags and unrelated metadata. Manual leaves ordinary resets to the operator; an enabled hard-wall emergency recovery can still act. Off suppresses lifecycle handling. Automatic still requires the issued cycle authority and family capability allowlist: switching modes cannot upgrade a previously manual cycle or undo a command already dispatched. Future workspaces have no hidden override.

Partial or unknown outcomes list each workspace and whether its write was committed, not written or unknown. No automatic retry or rollback occurs. Refresh the summary read-only and reload the selected policy before another deliberate Apply; a failed selected-view refresh keeps individual Save blocked and retains the draft. On older runtimes without the bulk endpoint, the action is unavailable and individual editing remains available.

#### Agent skills {#admin-skills}

`#admin/agents/skills`: Install or uninstall Codorq skills for each agent family.

#### Capabilities {#admin-capabilities}

`#admin/agents/capabilities`: Configure family and model capability tiers for routing.

#### Runtime {#admin-runtime}

`#admin/system/runtime`: Inspect database and paths; configure heartbeat TTL and notifications.

#### Diagnostics {#admin-diagnostics}

`#admin/system/diagnostics`: Preview and export sanitized support evidence. Raw details remain opt-in.

#### Managed workspace groups {#admin-groups}

**Settings › Workspaces › Groups** (`#admin/groups`, or **Settings › Manage groups** in the header) manages workspace groups. A group is a set of workspaces you choose so you can pause or resume them together with one operator hold. It is not the namespace: the **Namespace** selector in Settings picks the data partition that isolates workspaces, tasks, memory and messages, and a workspace never changes namespace by joining a group.

- **Create** a group with a title; an empty group is kept until you add workspaces.
- **Rename** changes only the title; the group keeps its id, members and holds.
- **Add** or **Remove** a workspace at any time. A hold on the group covers the workspaces that are members when work is checked, so a workspace added later is covered and a removed one is not.
- **Archive** hides a group without deleting its workspaces, tasks or history. Archiving is refused while a hold on that group is active: end the hold first, so nothing resumes silently. **Restore** brings an archived group back without re-applying any hold.

Only the operator can change groups or hold a group (the UI sends the operator header; the CLI is `codorq workspace-group-*` and `codorq operator-hold-set --scope group --group <id>`). Agents can list groups but not change them.

#### Namespaces {#admin-namespaces}

`Settings → System → Namespaces` (`#admin/namespaces`) shows the current namespace and the namespaces discovered from runtime and
workspace data, with links to the workspace launcher and workspace intake.

#### Execution Environment {#admin-execution-environment}

`Settings → System → Environment` (`#admin/execution-environment`) shows preflight checks for each
agent family: binary availability, configuration, authentication and Codorq MCP visibility.

#### Managing Skills

You can manage the skills available to different agent families (Codex, Claude, Antigravity) in **Settings → Agents → Skills**:

1. Select a skill from the repository list.
2. Select the target agent families.
3. Use **Install** to copy the skill into the family's local skill directory.
4. Use **Force Re-install** if you need to overwrite an existing skill version.
5. Use **Uninstall** to remove the skill from the selected families.

Note: Core skills such as `codorq-mcp` are protected and require explicit confirmation before removal.

## Core Concepts

### Workspace

A workspace is one delivery scope.

It can point to:
- one repository
- one subdirectory
- multiple related paths across repositories

Examples:
- one frontend repository
- one backend service subdirectory
- UI + BFF + infrastructure + identity configuration together

You can create a new workspace and its first summary task directly from the UI with `Create Workspace`.

### Agent

An agent is one active participant in a workspace.

Supported families:
- Claude Code (`claude`)
- Codex CLI (`codex --no-daemon` for manual panes)
- Antigravity (`agy`)
- Human

Claude Code, Codex CLI and Antigravity are supported within the documented Codorq MCP and hooks
scope. OpenCode is experimental: use the native OpenCode TUI with Codorq MCP. The linear terminal
adapter is optional, and installed-client validation is still unverified. The compatibility
contract (`docs/user/PUBLIC_PRODUCT_CONTRACT.md` in the source repository) records the tested scope
of each family.

### Lead

Each workspace should have one lead.

The lead coordinates:
- planning
- task breakdown
- ownership
- review flow
- QA flow
- completion decisions

The lead can be an agent or a human operator.

### Terminal Session

Codorq treats terminal sessions as the execution plane.

The `Terminal Sessions` panel shows whether a registered agent instance is backed by a live Codorq session:
- `connected`
  The linked session updated recently and looks alive.
- `stale`
  The linked session has not updated for more than 10 minutes.
- `missing`
  No live Codorq session is currently linked for that registered agent instance.

Codorq also shows an `Expected Roster` for the selected summary task when that task has a starter roster.
This helps you see which planned terminal roles still need to be launched.
If a planned slot is still missing, you can assign an already active workspace agent as a fallback for that slot. This persists the handoff on the workflow roster until the intended session comes online or the slot is reassigned again.
If the live lead is missing and the workflow roster already has an assigned fallback lead, Codorq shows a `Lead failover suggestion` in the agent strip.

The `Execution State` card complements this with:
- execution plan counts
- running execution slots
- registered agent count
- currently connected terminal session count

### Task

A task is one unit of work.

A good task should include:
- clear title
- description
- assigned agent or expected roles
- acceptance criteria
- test plan
- optional external references in task metadata, using `primaryRef` for the main ticket and `relatedRefs` for context tickets, dependencies, or background references
- Prefer a system-agnostic shape for external references so the same task model works with Jira, Linear, GitHub Issues, or other trackers.
- A reference should carry at least a tracker identifier and, when available, a URL.

If QA fails a task, Codorq requires a fresh implementation and review pass before QA reruns:

```text
qa_failed -> in_progress -> ready_for_review -> review_in_progress -> ready_for_qa
```

A direct `qa_failed -> ready_for_qa` transition is rejected. This keeps small post-QA fixes from bypassing independent review.

## Recommended Daily Workflow

1. Open the `Workspaces` tab.
2. Select the active workspace.
3. Confirm or update the lead.
4. Select the active summary task.
5. Review the named task workflow, Task flow, findings, QA, and conversation.
6. Start the correct workflow if the summary task has not yet been decomposed.
7. Move tasks through planning, review, implementation, and QA as appropriate.
8. Record findings and QA evidence.
9. Post structured instructions or handovers into the workspace channel.

## Memory Search

The `Memory explorer` supports focused recall, not just free-text search.

Use filters in this order when possible:
1. `scope`
2. `memoryType`
3. `topic`
4. optional age or agent filter

This usually gives more useful results than broad free-text search alone.
10. Close work only when implementation, review, and QA are complete.

## Summary Task Workflow Gate

Codorq treats larger work items as summary tasks.

The summary task is the parent item that holds:
- the original request
- the current workflow type
- the phase
- the approval state
- execution readiness

Open a named task detail to see its `Task workflow` section. Planning approval and execution release apply only to that task. The workspace Task flow remains an aggregate view; it does not silently select a summary. A root task without children is an executable leaf unless explicitly marked as a summary.

The section separates planning prerequisites from execution, review, QA and delivery. Completed work has no implementation action; `tested` remains awaiting delivery or workflow closure according to its completion policy. Operator approval/release actions are separate from steps handled by the lead.

### Workflow Types

Codorq currently distinguishes three workflow types:
- `delivery`
- `review`
- `analysis`

These are derived from task kind and from the action you start from the summary task.

### Start Actions

Use the summary-task action that matches the real job:
- `Start Planning`
  Use for delivery work such as features, bugfixes, refactors, and larger operational changes.
- `Start Review`
  Use for `pr_review` and `doc_review`.
- `Start Analysis`
  Use for planning, specification preparation, and research.

### Delivery Workflow

Delivery work is gated.

Typical flow:
1. Create the summary task.
2. Click `Start Planning`.
3. Let the lead and supporting agents complete planning child tasks.
4. Open the named summary task and review `Task workflow`.
5. Click `Approve Plan` only when the planning prerequisite tasks are complete.
The approval task itself is the operator gate, not one of the prerequisites that must already be done.
6. Click `Release Execution` only after plan approval.
7. Let implementation tasks move through review and QA.

Use the `Terminal Sessions` panel during this flow to verify that the lead and supporting roles are actually online.

### Review Workflow

Review work does not use the same approval gate as delivery work.

Typical flow:
1. Create the summary task.
2. Click `Start Review`.
3. Let reviewers and QA create findings and review synthesis.
4. Open follow-up implementation tasks if the review discovers actionable issues.

Use the `Expected Roster` section to see whether the planned reviewer and QA roles have registered their terminal sessions yet.

### Analysis Workflow

Analysis work is for preparation and investigation.

Typical flow:
1. Create the summary task.
2. Click `Start Analysis`.
3. Let the lead and supporting agents produce findings or clarifications.
4. Convert the result into a delivery or review workflow if more work is needed.

## Task Lifecycle

Codorq uses a lean workflow for tasks.

Statuses:
- `draft`
- `ready`
- `in_progress`
- `blocked`
- `ready_for_review`
- `review_in_progress`
- `changes_required`
- `ready_for_qa`
- `qa_in_progress`
- `qa_failed`
- `tested`
- `done`
- `cancelled`

### What Each Status Means

`draft`
- The task exists, but is still being shaped.
- Use this during planning and decomposition.
- Add acceptance criteria and test plan here.

`ready`
- The task is defined well enough to start.
- It should have clear scope and expected outcome.

`in_progress`
- An implementer is actively working on it.

`blocked`
- The task cannot currently move forward.
- The reason should be visible in task details, comments, or channel updates.

`ready_for_review`
- Implementation is ready for review.

`review_in_progress`
- A reviewer, not the implementer, is reviewing it now.

`changes_required`
- Review found issues that must be fixed before QA.

`ready_for_qa`
- Review is complete and the task is ready for QA validation.

`qa_in_progress`
- A QA agent, not the implementer, is validating it now.

`qa_failed`
- QA found failing checks or unacceptable behavior.
- The task must return to implementation work.

`tested`
- QA passed on Git-delivered work, and the change now waits for integration into the main branch.
- It is not finished yet: the Board shows it in the Integration lane.

`done`
- The task is complete and accepted.
- Git-delivered work reaches `done` only when the lead closes it from `tested` with delivery
  evidence after integration.

`cancelled`
- The task will not be completed.

### Completion policy

A task's `completionPolicy` decides where a QA pass lands:
- `git` (or a task with `evidence.commit`): QA PASS moves it to `tested`. The lead closes it as
  `done` after integration, with a delivery receipt; no other agent may close `tested` work.
- `non_git` (with `nonGitResultRef`): QA PASS closes it straight at `done`.

A task with neither a policy nor `evidence.commit` cannot pass QA until one is set. Tasks already
`done` before this policy keep their status.

## Allowed Status Transitions

Codorq does not allow arbitrary status jumps.

Valid transitions:
- `draft -> ready | cancelled`
- `ready -> in_progress | blocked | cancelled`
- `in_progress -> blocked | ready_for_review | cancelled`
- `blocked -> ready | cancelled`
- `ready_for_review -> review_in_progress | cancelled`
- `review_in_progress -> changes_required | ready_for_qa | cancelled`
- `changes_required -> in_progress | blocked | cancelled`
- `ready_for_qa -> qa_in_progress | qa_failed | cancelled`
- `qa_in_progress -> qa_failed | tested | done | cancelled`
- `qa_failed -> in_progress | blocked | cancelled | tested`
- `tested -> done | in_progress | cancelled`

`done` and `cancelled` are terminal states.

Some of these are guarded further:
- `qa_in_progress -> done` needs the `non_git` completion policy.
- `tested -> done` is the lead's close with a delivery receipt.
- `tested -> in_progress` reopens tested work when integration needs a code change.
- `qa_failed -> tested`, and `blocked -> tested` for a candidate held straight from `qa_failed`,
  record a later independent QA pass on the same unchanged, review-approved candidate.
- A lead may release a finished implementation handoff stuck in `blocked` or `ready` straight to
  `ready_for_review`, and may close a summary task straight to `done` from `ready` or
  `in_progress`.

Active statuses are not reservations. Move a task to `in_progress`, `review_in_progress`, or `qa_in_progress` only when the owner is executing that implementation, review, or QA in the same turn.

## Board Drag And Drop

The execution board supports drag-and-drop.

Use it to move a task card from one status column to another.

Important:
- only valid target columns will behave as drop targets
- invalid transitions are blocked by both the UI and the backend
- dropping a card updates the real task status, not just the visual board

If a drop is not accepted:
- check whether the workflow allows that transition
- check whether the task should first move through review or QA

## Working With Tasks

### Creating A Task

Use `New Task` in the `Workspaces` toolbar.

Recommended minimum fields:
- title
- kind
- assigned agent or required roles
- acceptance criteria
- test plan

For larger efforts, create a summary task first and start the correct workflow from that task instead of manually creating all child tasks yourself.

### Editing A Task

Click a task card to open the task modal.

You can update:
- title
- status
- priority (0..4, where 0 renders as P0 and is highest)
- kind
- assigned agent
- required roles
- acceptance criteria
- test plan
- description

### When To Move A Task Forward

Move a task from:
- `draft` to `ready` only when it is well-defined
- `ready` to `in_progress` only when implementation is starting now
- `in_progress` to `ready_for_review` only when implementation is genuinely ready
- `ready_for_review` to `review_in_progress` only when review is starting now
- `review_in_progress` to `ready_for_qa` only when review has passed
- `ready_for_qa` to `qa_in_progress` only when QA is starting now
- `qa_in_progress` to `tested` (Git-delivered work) or `done` (`non_git` policy) only when QA
  evidence supports acceptance
- `tested` to `done` only as the lead, once the change is integrated and the delivery receipt
  is recorded

## Review Findings

Use findings to record reviewer feedback in structured form.

Each finding can include:
- severity
- category
- title
- detail
- file path and line
- proposed fix
- status

Typical finding statuses:
- `open`
- `accepted`
- `rejected`
- `fixed`

Use findings when:
- a review discovers a bug
- there is an implementation risk
- test coverage is missing
- docs or design need correction

## QA Results

QA results are separate from review findings. Open a named task from Tasks Board, Review & QA,
or its detail page, then expand **Quality actions → Record QA Result**. The task title and ID stay
fixed while you choose the workspace QA agent, outcome, executed checks, failing checks and notes.
A saved result appears beside that same task. Use **Record or update finding** to add a finding or
update its detail and status. Failed saves retain the draft; selecting another task starts a fresh draft.
The Board has no generic workspace-wide QA entry form.

## Review Timeline

The Tasks inspector opens with a Review timeline that puts findings, QA results, and task
transitions on one chronological line, grouped by review round. A round starts at each
`ready_for_review` handoff and shows the actor, branch, and commit it carried. Finding states are
spelled out as fixed, accepted as residual risk (not fixed), rejected, or still open. The timeline is
derived only from durable records (task events, findings, QA results, archived metadata). Finding
resolutions appear only when an explicit status-transition event exists; mutable timestamps on
legacy finding rows do not invent historical resolution times. Pass `actorAgentId` when updating a
finding status to attribute that transition. The
detailed Review findings and QA results sections stay below it. The web UI reads it from
`GET /api/tasks/timeline?workspaceId=<id>&taskId=<id>`.

Use them to capture:
- who executed QA
- pass or fail outcome
- executed checks
- failing checks
- notes

Examples of executed checks:
- unit tests
- API smoke tests
- manual acceptance flow
- regression checks

## Workspace Channel Usage

Use **Agents → Messages** to post structured operator notes. Read preserved technical channel history in **Observability → Events**.

Common topics:
- `workspace/<id>/control`
- `workspace/<id>/review`
- `workspace/<id>/human`
- `workspace/<id>/chat`

Common event types:
- `instruction`
- `task_started`
- `task_done`
- `task_blocked`
- `review_requested`
- `handover`
- `note`

Use channels for:
- instructions
- handovers
- unblock requests
- human decisions

Do not treat the channel as the only source of truth.
The task system, findings, QA results, and memory remain the durable record.

## Human Operator Responsibilities

As a human operator, you typically:
- confirm workspace scope
- assign or override lead
- keep task definitions sharp
- watch for blocked work
- check findings and QA results
- post decisions and instructions
- decide when work is actually complete

## Operator Lifecycle And Recovery

An intentional exit or an operator-closed inactive record is **closed**. A proven unplanned end is **connection lost**; **end unknown** means no exit reason was recorded. Cockpit health includes ended agents only when real outstanding assignments or lead ownership need recovery. Task reassignment remains a separate lead responsibility. In Agents, select **Dead** or **All** to inspect retained records; **Close record**, then **Confirm close**, closes an inactive unknown/lost record without deleting history or preventing a verified identity resume. If the agent has resumed, the close action is refused; refresh its record.

Use this table before changing a live agent, terminal, workspace, or runtime. A provider UI,
terminal title, or restored process is not durable Codorq state. Update Codorq explicitly, then
verify both the Cockpit projection and the affected agent's next `workspace_my_work` result.

In the **Required control** column, `c` means an operator-typed check-in from the affected pane;
`agent_update` changes the existing agent row; **rebind** means reclaiming the expected identity
when possible and binding the current session and top-level `primaryPaneId`.

Tmux pane ids such as `%444` are stable handles **only within the lifetime of the tmux server that
issued them**: they survive splits, moves, swaps, and reindexing, which window and pane indices do
not, but a tmux server restart begins numbering again and can reissue an id that used to mean
another pane. Codorq stores no server-incarnation marker, so after a tmux or machine restart treat
every recorded pane id as stale evidence: identify the pane by the conversation running in it, read
its current `$TMUX_PANE`, and rebind with that.

| Trigger | Operator action | Agent action | Verify in the Cockpit | Required control |
| --- | --- | --- | --- | --- |
| Model or effort changes inside the same running agent | Change the provider setting, then tell the existing pane to synchronize it. Changing only the provider UI is not enough, and neither is the agent's own belief about which model it is — that comes from a system prompt the switch does not refresh, so the operator's statement is the authority. | Call `agent_update` with `model` and, for effort, `effortLevel`, on the same agent id, then run `workspace_my_work`. `npm run dev -- c --model <model>` supplies a model only while auto-registering or reclaiming a stale identity; for an agent that is already live it goes straight to the queue refresh and leaves the recorded model untouched. | Agent inspector shows the recorded model and roles; inspect raw agent metadata or **Settings → Agents → Capabilities** data for effort/capability. | `agent_update`, then `c` |
| Roles change for a live agent | Edit the intended participant from Agent Details (open the agent inspector side panel and edit roles under the Roles section) or with `npm run dev -- agent-update --id <agentId> --roles <csv>`, not a newly registered copy. Assigning the `lead` role and transferring workspace leadership are separate decisions. | Call `agent_update` with the full intended `roles[]`, then run `workspace_my_work`. Do not call `agent_register` just to add a role. Over MCP an agent changes only its own roles and the workspace lead changes others'; adding `lead` is the operator's, from the web UI agent inspector or `npm run dev -- agent-update --id <agentId> --roles <csv>`. | Agent inspector shows the new roles; the lead badge changes only after an explicit lead action. | `agent_update`, then `c` |
| Paths change for the same workspace | Update that workspace's paths while keeping its stable workspace id. | From the new working directory, run `c`; if path inference is ambiguous, resolve/select the workspace explicitly. Keep the existing live agent identity. | Workspace paths, agent id, and assigned task still point to the same workspace. | `c`; no new registration |
| A terminal intentionally moves to a different workspace | Finish or hand off old work and stop routing to the old workspace identity. | End the old participation, then register or reclaim the appropriate identity in the target workspace and bind that pane. Agent identities are workspace-scoped. | The old workspace no longer treats the pane as capacity; the target workspace shows one bound identity. | Real exit plus rebind |
| A new pane is split | Start one agent process in the new pane. Do not copy another pane's id or backend agent id. | First use any identity already created by a session hook; otherwise register once, bind the new pane's own `$TMUX_PANE`, then run `workspace_my_work`. | A unique agent row and live binding appear for the new pane, with the expected roles. | Rebind, then `c` |
| A pane is moved, swapped, or reindexed | Target it by stable pane id, not `session:window.pane` coordinates captured earlier. | Keep the same agent identity and refresh the binding from that pane with `c` or `session_start` using its current `primaryPaneId`. | Agent title and binding target agree on the same pane id; work remains on the same agent id. | `c` or rebind |
| The same CLI conversation resumes or restarts | Resume the exact provider thread for that pane; do not use one global “resume last” rule across a fleet. | Reclaim with the known `priorAgentId`, current `sessionId`, and current `primaryPaneId`, then compare the returned id with the expected id before working. | The expected id is live, bound to the expected pane, and still owns the expected task. | Rebind, then `c` |
| An agent is intentionally rotated or replaced in one pane | Let the old agent finish or stop it, and unregister it only as part of that real exit/rotation. | A replacement process or family registers a new identity; it must not reuse the old backend id or display name. | The pane title and binding name the replacement; the old identity is no longer dispatchable. | Real exit, then new registration/rebind |
| Registration reports a different id or `duplicate_identity` | Pause routing to the affected pane and inspect both identities and bindings. Do not retry registration in a loop. | Keep the identity proven by the current pane/session, report both ids, and retire only the confirmed stale duplicate. | `workspace_idle_report` no longer lists a duplicate diagnostic, and `workspace_my_work` succeeds for the retained id. | Rebind or retire stale duplicate |
| Machine crash, tmux restore, or mass pane restart | Pause dispatch, restore each exact conversation, recover the prior lead, and audit every active/assigned task before unpausing. Pane ids recorded before the restart are stale evidence, not addresses. | Each pane reclaims and binds its own identity; the lead re-reads and reroutes stale assignments. | Every expected agent is in `idleAgents` or `busyAgents`, not only visible in tmux; task assignees are live and dispatchable. | Rebind every pane, then one `c` each |
| Provider quota, spend limit, or session capacity is exhausted | Pause the individual agent in its inspector, or pause the affected family for the workspace; record the provider-specific reason and any externally verified reset condition. Do not assume Preflight predicts account capacity. | Checkpoint active work. Unregister only if the process is actually exiting or going offline. After capacity is verified, resume and run `c`. | Paused/quota-blocked agents disappear from dispatchable capacity and automated wakes; after resume, the agent is live and its queue is visible again. | Pause/resume, then `c` |
| An automated wake arrives while an operator is typing | Finish or clear the input normally; do not treat the runtime wake as operator authorization. | No action is required from a wake that was deferred. Run the eventual check-in without replacing operator text. | Scheduler evidence records `user_input_present`; a later clear-pane wake or typed `c` performs the check-in. | No action, then `c` when clear |
| Context is near compact/clear | No operator action is normally required unless the agent asks for a decision. | Write `capture_checkpoint` and `memory_post_status` for the exact directive, verify the written checkpoint and cycle acknowledgement, then wait for the runtime or operator to perform the allowed reset. A review/QA handoff or `tested` task is not a clear boundary: all contributed tasks must be `done` or `cancelled` with no open findings and a durable latest handoff. Ordinary automatic compact retains unfinished context below `waitingCompactPct` (default 80%, Claude 50%); the hard-threshold decision path remains separate. Codex automatic clear is unsupported. | Task evidence, handoff, and memory remain visible; after resume, `workspace_my_work` restores the durable assignment. | Checkpoint first; no identity change |
| Workspace is paused, draining, or resumed | Set `paused` to stop claims immediately, `draining` to let current work finish without new claims, and `active` to resume. | While paused, do not claim. While draining, finish current work and stop. After activation, run `c`. | Workspace status changes; no new claims appear while paused/draining; active agents reappear after resume. | `workspace_set_status`, then `c` |
| Runtime config or code changes require restart | Pause/drain work, back up durable state when the change affects storage/config, run `npm run build:all` after source/UI changes, stop the old runtime, then start it with the intended environment. | Reinitialize the MCP transport if needed. From tmux, run `c` so current pane evidence is rebound; if the session is unknown or stale, explicitly reclaim/register and bind before `workspace_my_work`. | Health responds, Work → Plans Preflight reports actual results, Logs show the new runtime, and expected agents/tasks reconnect. | Runtime restart, then rebind/`c` as needed |
| Clean shutdown or an end hook fails | Drain or pause first and allow agents to finish durable handoffs before stopping CLIs, tmux, and the runtime. | Record task state and checkpoint before exit. If an end hook fails, capture manually; unregister only because the session is truly ending, never merely because it is idle. | Tasks/findings/QA remain durable and the exited session no longer appears as live capacity. | Checkpoint plus real exit |
| Backup, upgrade, migration, or restore | Follow the [Backup and Restore Runbook](BACKUP_AND_RESTORE.md), stop writers for restore, preserve a rollback copy, and validate before reopening dispatch. | After restore, register/rebind against current terminals instead of trusting old live-agent rows or pane coordinates. | Expected workspaces, tasks, findings, QA, and memory are present; health passes and bindings are current or explicitly stale. | Backup/restore, restart, then rebind/`c` |
| A protected action needs approval | Resolve the typed request in the Cockpit. Free-form “ok”, channel chat, or an automated wake is not authorization. | Create an `approval_create` record and keep work blocked or `waiting_for_human` until a valid approve/deny decision lands; the requester cannot self-approve. | Operator Feed shows the pending request and its resolved decision/decider kind. | Typed approval; no substitute |

The Cockpit is five bounded bands, in this order: Progress (see below), Needs you (operator
decisions and clarifications only), Claimed, no recent activity (claims with no task-linked
evidence inside the workspace evidence window), Recent task activity (claims with such evidence),
and Lead (the current lead in one line, with lead-owned work collapsed under Lead is handling).
Decision bands wait for the selected workspace and release graph before publishing counts or
links. Their full lists carry the same resolved release, including an explicit All releases choice.
Workspace-wide approvals remain visible under release filters; decisions tied to other releases
remain discoverable through the wider-scope notice.

Recent task activity also states how many claimed tasks had activity and how many had none. No
recent activity does not prove that an agent has stopped: it may be working without writing to
Codorq. Each band shows at most five rows and states its full total. A band with items ends in a
View all link to an exact URL; an empty band has no View all, since it would only open an empty
list. The links: `#home/needs-you` and `#home/lead-queue` open that band's full list with the same release
scope and only that band's items, with approvals decided in place, the two claim bands
open Tasks filtered by `taskExecution=stalled|executing` with the same classifier and window, and
Release opens workspace Metrics. Reload and Back reproduce each view, and Back returns
focus to the View all link. Selecting a row opens that task or agent page; the Cockpit has no
persistent Inspector. The operator feed, activity log and operator ↔ lead conversation are
`#home/feed`, `#events` (Observability) and `#home/conversation`. A selected workspace uses the same scoped Cockpit, with exact-ID approvals decided in place. Metrics and Task flow are separate links. Under a release scope, task-less decisions remain labelled workspace-wide; decisions on other releases are excluded with an explicit count.

Progress counts executable leaves only: summary containers are never counted and cancelled leaves
are reported separately, outside the denominator. Each leaf sits in exactly one stage, so done,
tested (QA passed, awaiting delivery), ready, in progress, review or QA, rework (changes required
or QA failed), blocked and draft add up to the leaf total. Only done is complete; the percentage is
done of the leaf total and reads `—` when there are no leaves. For a selected workspace the band
names its active release, the snapshot time and the delivery-proven figures, and every count opens
Tasks with `taskRows=leaves`, that stage's statuses and an explicit `release` (`all` included),
listing exactly the leaves it counted. With All workspaces selected, the band adds up every
workspace or only those with meaningful task activity in the last N hours or days
(`activeWithin=<N>h|<N>d|all` in the URL, 7 days by default), and states how many workspaces it
included. Meaningful activity is a status change, first real work evidence or a new task; activity
pings, scheduler bookkeeping and other row updates do not count. The window only chooses
workspaces; their counts are current totals. Each workspace is its own row, with its own active
release, counts that open its Tasks drilldown, and its last activity; releases of different
workspaces are never merged. The band lists at most five workspaces, most recently active first,
and its View all opens `#home/progress` with every included workspace. A workspace outside the window that still needs a decision is named
under the totals, and its items stay in Needs you, which the window never filters. A failed or
missing summary is shown as unavailable, never as zero.

Long lists render one page at a time: the full Needs you and Lead is handling views (10 items,
most urgent first), the All workspaces matrix (25 workspaces), the Tasks Releases tree, a
workspace's agents (4), lead history (3 transitions) and terminal sessions. The Releases tree first
shows 8 rows in total, summaries in order with up to 5 of their subtasks each; Show more then adds
15 top-level tasks, or 5 subtasks under one summary. Terminal sessions start collapsed to their
status counts (for example `3 active · 2 stale`) and open 3 at a time. A line under the list states `Showing N of M`,
and Show more or Show all reveals the rest and moves keyboard focus to the first newly shown item;
nothing is dropped. A task opened by link is always inside the shown range. A refresh keeps what
was revealed; another view, workspace, release scope or filter starts again from the first page. Recent approval
decisions page 5 at a time with Previous and Next; pending approvals keep a page of 20. In the All workspaces matrix an idle workspace reads `Idle` on one line,
any stalled, awaiting-evidence or unobserved count stays visible, and the snapshot time is stated
once in the table header.

In the Cockpit action inbox (Needs you → View all), an approval stays in Pending until the server confirms the decision.
The row then shows Approved or Denied with its decision time and actor before moving to Recent
decisions. Recent includes the last 60 days; Search archive can filter older records by date,
status, workspace, and text, with bounded pages. The record keeps the request description,
requester, and expandable metadata. An approval decision records authorization only; it does not
show that a push, pipeline, or other follow-up action ran.

For pane commands and the complete crash sweep, use the
[Tmux Operator Cheat Sheet](TMUX_OPERATOR_CHEATSHEET.md), which ships alongside this manual.
All required MCP recovery inputs, parameter shapes, and runtime session lookups are self-contained
in the checklists below; for optional scheduler, quota, hook, and context-policy settings, source checkouts
also provide `docs/user/TOOLS_REFERENCE.md` and `docs/user/CONFIGURATION.md`.

### Planned Maintenance Or Machine Restart

Use this procedure when you can prepare for a runtime, tmux, terminal, or machine restart. Unless
the Cockpit shows a completed planned-restart recovery run for the affected workspace, do not
assume that it reconstructed the fleet automatically. Treat the checklist as a controlled handoff:
stop routing first, make every participant durable, stop the runtime last, then restore and verify
identities before routing resumes.

#### Before shutdown

1. Set every affected workspace to `draining`. Use `paused` instead when no active turn should
   continue. The current reliable control is MCP `workspace_set_status`; an execution plan's
   **Work → Plans → Pause** button pauses that plan only and is not a workspace-wide substitute.
   Confirm that no new claims or automated wakes are being delivered.
2. Record the expected roster before changing any terminal:

   | Workspace | Logical agent/callsign | Roles | Current agent id | Runtime session id | Current pane | Active/assigned task | Lead? |
   | --- | --- | --- | --- | --- | --- | --- | --- |
   | `<workspace-id>` | `<callsign>` | `<roles>` | `<agent-id>` | `<session-id>` | `<pane-id>` | `<task-id or none>` | `yes/no` |

   **Safe lookup of the Codorq runtime session id**:
   - In an active agent pane: inspect the environment variable `$CODORQ_SESSION_ID`, or read the
     `sessionId` returned in the mutation receipt of `session_start` (`session.sessionId`)
     or `agent_register` (top-level `sessionId`).
   - In the operator Cockpit UI:
     - In the **Workspaces** tab: select the workspace and locate the **Terminal Sessions** panel,
       where each active card displays the full, un-truncated runtime `sessionId`.
     - In the **Agents** tab: select an agent row to open the **Agent Inspector**; the editable **Terminal Binding**
       input contains the full session id (the header chip displays an 8-character prefix `session <id[:8]>`).
     - Elsewhere in the UI, session chips display an 8-character prefix only (`session <id[:8]>`).
       For recovery, use the full un-truncated `sessionId` from the **Workspaces** tab's **Terminal Sessions** panel.
   - Via HTTP API: query `GET /api/workspaces/sessions?workspaceId=<workspaceId>` (returns `{ ok: true, sessions: [ { agentId, displayName, sessionId, sessionStatus, ... } ] }`)
     or `GET /api/workspaces/agents?namespace=work` (returns `{ ok: true, agents: [ { id, displayName, sessionId, ... } ] }`; add `workspaceId=<workspaceId>` to scope it, and `includeExpired=true` to include expired identities, which are omitted by default).
   - **Critical distinction**: The provider's conversation or thread id (e.g. Claude session UUID, Codex thread id,
     or Gemini chat id) is NOT the Codorq runtime session id. Never use a provider conversation id during Codorq recovery.
3. Ask every live agent to finish its current atomic step, write its task state, and capture a
   checkpoint. Wait for an explicit acknowledgement from each required participant. Do not infer
   success from a pane title or an idle prompt.
4. Verify the durable state with `workspace_my_work` for each agent and one
   `workspace_idle_report` for the workspace. Resolve or explicitly record any active task assigned
   to a participant that will not return.
5. Exit each agent CLI normally. A real exit may unregister or expire the runtime session; an idle
   agent must not unregister merely because it has no task.
6. Stop the Codorq runtime last. If storage, configuration, or the release folder will change,
   follow the backup/upgrade instructions before stopping it.

#### After startup

1. Start PostgreSQL and the Codorq runtime before starting or rebinding agents. Verify the health
   endpoint and open the Cockpit. Keep affected workspaces `paused` or `draining`.
2. Recreate or attach to the intended workspace-specific tmux sessions. Pane ids from the previous
   tmux server are historical evidence only; obtain the new pane id from inside each pane.
3. Resume the exact provider conversation intended for each logical pane. Never use one global
   `resume --last` rule for a multi-agent fleet: several panes can resume the same conversation.
4. Recover the declared lead pane first. Reclaim the prior lead identity with its existing Codorq
   runtime session id and the current pane evidence. Do not clear a stale lead pointer or claim a
   new lead merely because the old pane id disappeared:
   - If the lead's runtime session is still active:
     ```json
     // session_start
     {
       "workspaceId": "<workspace-id>",
       "agentId": "<lead-agent-id>",
       "sessionId": "<prior-lead-session-id>",
       "primaryPaneId": "<new-tmux-pane-id>"
     }
     ```
   - If the lead identity expired or runtime restarted:
     ```json
     // agent_register
     {
       "workspaceId": "<workspace-id>",
       "family": "<lead-family>",
       "roles": ["lead"],
       "priorAgentId": "<prior-lead-agent-id>",
       "primaryPaneId": "<new-tmux-pane-id>",
       "claimLeadIfMissing": true
     }
     ```
5. Recover each worker, reviewer, and QA pane from inside that pane. Distinguish the recovery paths:
   - **Reconnecting to known live session**: Use direct `session_start` recovery when reconnecting to a
     known existing agent and runtime session that can be rebound to the new pane:
     ```json
     // session_start
     {
       "workspaceId": "<workspace-id>",
       "agentId": "<agent-id>",
       "sessionId": "<runtime-session-id>",
       "primaryPaneId": "<new-tmux-pane-id>"
     }
     ```
   - **Identity expired or runtime restarted (stranded pane)**: When the identity has expired or no canonical
     runtime session remains while the CLI is still running, call `agent_register` with `priorAgentId`
     and current `primaryPaneId` evidence. Omit `priorAgentId` only when adding a genuinely new participant:
     ```json
     // agent_register
     {
       "workspaceId": "<workspace-id>",
       "family": "<agent-family>",
       "roles": ["dev", "reviewer"],
       "priorAgentId": "<prior-agent-id>",
       "primaryPaneId": "<new-tmux-pane-id>"
     }
     ```
   - **Takeover of another live session**: Use operator-approved takeover only when replacing a distinct live
     incumbent or session after verifying both sides and resolving the typed approval in the Cockpit.
   A lead must not bind another pane's identity through the lead's own MCP process.
6. For every pane, compare the expected roster row with the final agent id, callsign, roles, current
   pane id, task assignment, and lead flag. A repaired title alone is not proof of recovery.
7. Run `workspace_idle_report`. Every required participant must appear in `idleAgents` or
   `busyAgents`, or be explicitly accepted as non-dispatchable. Perform the active/assigned task
   sweep from the crash-recovery checklist and correct stale assignments.
8. Set the workspace to `active` only after the roster, lead lock, pane bindings, and task graph all
   agree. Then send one bounded `c` to recovered agents that have work; do not flood every pane with
   repeated check-ins.

#### Stop when identity evidence disagrees

- If the resumed conversation belongs to a different logical slot, exit it or leave the pane
  unbound and resume the correct conversation. Never solve that mismatch by taking over the
  identity named in the conversation.
- If a lead is already live in the declared lead pane, another pane must not recover an obsolete
  copy of that lead identity. Restore that pane as its intended worker/reviewer/QA slot instead.
- If registration returns an unexpected id, duplicate identity, occupied pane, or stale live
  binding, stop retrying. Inspect the roster, runtime session id, process evidence, and current pane
  from both sides.
- Use an operator-approved takeover only after confirming the incumbent is truly obsolete, the
  target session and pane belong to the intended logical slot, and the request moves between two
  distinct sessions. Reject a request whose incumbent and target session ids are identical.
- Free-form approval in chat is not enough. Resolve the exact typed approval in the Cockpit and
  verify the resulting binding afterward.

Copyable recovery prompt for one correctly resumed pane:

```text
Recover this pane after the planned restart. Reclaim your own prior Codorq identity using this pane's
current TMUX_PANE evidence and existing Codorq runtime session id (not the provider conversation id);
if the canonical identity or session is expired, re-register using agent_register with priorAgentId and
primaryPaneId rather than creating an unlinked identity. Run workspace_my_work and report the final
agent id, callsign, roles, pane id, assigned task, and lead flag. Do not claim unrelated work, and stop
if the expected logical slot and resumed conversation differ.
```

## Good Operating Practice

- Keep large goals as parent tasks and break delivery into smaller child tasks.
- Avoid moving tasks to `ready` without acceptance criteria, a test plan, and either `requiredRoles` or `assignedAgentId`.
- Do not skip review or QA by moving directly to `done`.
- Use findings for concrete review feedback, not free-form chat.
- Use QA results for evidence, not just general comments.
- Keep the channel focused on coordination and handover.

## Troubleshooting

### I cannot drop a task into a column

Most likely the workflow does not allow that transition.
Move it through the required intermediate state.

### A task feels stuck in `blocked`

Check:
- dependencies
- channel history
- missing review response
- missing QA input
- missing human decision

### The board and details disagree

Refresh the workspace.
Codorq persists the task state in the backend; the board is a live view of that stored state.

### An agent's terminal status line shows stale work

If a terminal status line or local CLI TODO (especially in Claude Code) shows stale work but the Codorq task queue differs, **trust Codorq**. The local CLI status is an ephemeral UI detail, not the durable source of truth for workspace coordination. Ask the agent to clear its local TODOs or synchronize with its assigned Codorq tasks.

### The operator feed shows a workflow or integrity refusal

When the runtime refuses a task write, nothing changes, and the refusal is recorded on the
workspace's instructions channel for the lead. The operator feed classifies each refusal:

- **Workflow refusal**: an agent used a tool wrongly. Examples are an invalid status transition, a
  missing field, a metadata key that only the runtime writes, or moving Git-delivered work from QA
  straight to `done` instead of `tested`. The agent gets the error at once and normally corrects
  it on its next call. These never appear under the feed's current actions. They stay in its
  history. A matching successful transition by the refused actor after the refusal marks it corrected: review forwarding for a runtime-owned review record, or QA moving to `tested` instead of `done`. A heartbeat, metadata touch, terminal status alone, or unrelated action does not prove correction.
- **Integrity refusal**: an agent tried to act outside its authority or identity. Examples are
  reviewing or testing its own work, a transition its roles do not allow, closing `tested` work
  that only the lead closes, setting a lead-only decision, or writing under an identity that does
  not match the pane's runtime session, or a foreign writer changing integration delivery. Unrecognized denials remain visible conservatively. These stay under current actions for 24 hours, or until
  the task is closed, so you can see them.

Every refusal says that no change was made. Repeated refusals of the same cause by the same agent on the same task
collapse into one entry with a count of earlier ones. The raw error is under **Refusal details**.
A refusal that keeps blocking progress is for the lead to resolve first; it reaches you only when
it needs an operator decision, such as an approval.

### The Cockpit shows Runtime or Agents in amber {#cockpit-runtime-health}

The Cockpit header shows a compact summary of two separate statuses, Runtime and Agents. Select it,
or open **Health** in the Cockpit section of the navigation, to see the details: what was checked,
when, and for which scope, with **Recheck now** and the agent actions. When either status needs
attention, the Cockpit page also shows a notice that links to Health.

**Runtime** says whether the Codorq runtime answers this page:

- `connected`: the last check answered within the last three refresh intervals (90 seconds).
- `not refreshed`: the last answer is older than that. Use **Recheck now**; if it stays old, the
  runtime may be overloaded or stopped.
- `unreachable`: the last check failed. The details show the error. Check that the Codorq runtime
  process is running, then recheck.
- `checking…`: no answer yet. This is never shown as healthy.
- `freshness unknown`: the answer has no valid timestamp, or it is ahead of this clock. Recheck;
  this does not establish current service or agent health.

**Agents** lists agents in the current scope (the selected workspace, or all workspaces) that
cannot be reached or woken:

- **Connection lost**: a known unexpected end needs work or lead recovery. **End reason unknown** means no exit reason was recorded and outstanding work or lead ownership still needs recovery. Closed records and inactive records without recovery work do not count as health problems.
- **No recent heartbeat**: the agent's heartbeat is older than its time-to-live. It may still be
  working, so look at its pane before acting.
- **Provider capacity pause**: the agent's model provider refused capacity, so automated wakes are
  paused until the pause ends or is cleared.

Each current agent entry names the agent and its workspace, says how long the problem has lasted,
and has an **Inspect** action that opens the agent. Connection and heartbeat warnings also offer
**Retire agent**. This loads the current record and all outstanding workspace assignments before
showing **Confirm retirement**. Ask the workspace lead to reconcile assigned work first; confirmation
is disabled while assignments remain, including held or blocked work. Refresh assignments after
reconciliation. Cancel leaves the record untouched. The runtime refuses retirement if the record
has become live in its fresh canonical snapshot or the record changed; refresh and inspect it instead.
This check does not atomically fence later external process or session changes, and a non-live
snapshot is not a universal proof that an external process has stopped.

Retirement retains history, detaches the session and terminal binding, and refreshes health and
the roster. It does not stop an agent process, complete or cancel tasks, or release holds. Existing
assignment recovery may reassign work arriving during confirmation or return an active stage to its
queue. A failed or ambiguous response requires a refresh before retrying. **Recheck now** only
refreshes runtime and agent health in the current scope; it does not recover or retire an agent.

Agents of archived workspaces and agents that
have unregistered are not listed as live failures. A retained capacity pause can outlive its agents:
it stays visible with its retry time or required clearance, but has no synthetic agent Inspect link.
Clear is unavailable here without an active agent. The lead can inspect the retained family pause when
an agent is available. While the runtime is unreachable, stale or has unknown freshness, current
agent health shows `unknown` rather than presenting old results as current.

Operator decisions and clarifications are in **Needs you**; lead/runtime blockers are in
**Lead is handling**. Urgency alone does not determine the queue. Tasks do not change either health status.

## Related Documents

Shipped with this manual in the release archive:

- [Quick Start](QUICK_START.md) and the [offline interactive guide](QUICK_START.html)
- [Tmux Operator Cheat Sheet](TMUX_OPERATOR_CHEATSHEET.md)
- [Backup and Restore Runbook](BACKUP_AND_RESTORE.md)

Source-checkout-only: `docs/user/GETTING_STARTED.md`, `docs/user/CONFIGURATION.md`,
`docs/user/TOOLS_REFERENCE.md`, `docs/user/RELEASE_PLANNING_OPERATOR_GUIDE.md`,
`docs/agents/AGENT_GUIDELINES.md`, `docs/agents/ROLE_GUIDES.md`,
`docs/agents/MULTI_AGENT_PLAN_EXECUTION.md`

### Adding one agent to a running workspace

Workspace Roster has an **Add agent** form for starting one more agent in a workspace that is already running. Choose the family, role and, optionally, a model, and give the agent a display name; the workspace itself is not asked for and is not changed. Codorq shows that name as the agent's callsign only when it has the callsign form of two letters, a middle part and a final part (for example `cl-sample-review`); otherwise the agent gets the next free callsign, which you can change afterwards in the roster's display name field. **Launch agent in new terminal** registers that one agent and starts it in a new window of the workspace's tmux session (`codorq-ws-<workspace id>`), using the same launch command as the launch wizard: Codex starts with `--no-daemon`, an explicitly configured `CODORQ_PG_SSL` setting is carried into the pane, and the agent binds its identity through its normal startup check-in. Existing agents, panes and terminal bindings are not touched. If the session did not exist yet, a WezTerm window is opened for it, or the result names the `tmux attach` command when WezTerm is unavailable.

The button is disabled while a launch is pending. The result names the tmux session, window and pane; the agent appears in the roster once its session connects. A paused, draining or archived workspace, a disabled or paused family, and a display name already used by an active agent are refused before anything is registered. The new window's terminal binding is saved before the launch command is typed, so the agent's own startup finds its pane already owned by the registered identity. If anything fails before the command is submitted, the empty window is closed and the registration withdrawn, so a retry leaves no duplicate. If tmux does not confirm the new window (it times out, or does not report the window it created), the registration is withdrawn and the error names the session to check for an empty window before retrying. If submitting the command cannot be confirmed, the identity and binding are kept and the error names the window to check; add the agent again only after resolving it.

### Copying an agent startup prompt

Workspace Roster separates navigation links from the **Start agent manually** action. Open the named delivery task for its planning controls, or Control for agent management. Copy the scoped startup prompt and paste it into an agent terminal in the workspace. A successful clipboard write shows “Startup prompt copied to clipboard” and temporary **Copied** feedback. If clipboard access fails, select the displayed prompt and copy it manually. The copy action launches nothing and does not register a new agent identity.


## Operator holds

Open **Operator holds** in Cockpit for runtime or the selected Group, in Workspace Control for the selected workspace, or in the Settings overview for any named scope. Choose families (none selected means all families), optionally enter a reason, then review the named scope and confirm **Pause new work**. A runtime hold covers every workspace across namespaces. A Group hold follows current managed membership; a workspace hold applies to one workspace.

A new hold starts **draining**: new claims, assignments and new-work wakes stop, while already authorized implementation, review and QA reach a safe handoff. It becomes **paused** when its in-flight count reaches zero. Counts and state refresh from the runtime; unavailable or failed refreshes never imply no holds.

The list shows source scope, families, reason and in-flight count. Workspace views include inherited runtime and Group holds. A member workspace hold shown under a Group affects only that member. Family-specific holds may affect only some agents; a hold count is not a claim that the entire scope is paused.

**Resume** ends exactly that hold. It never clears another hold, workspace status, family policy, agent pause, release hold or planned-restart drain. Resume an inherited hold at its source in Settings. If work remains stopped, inspect those other controls. The Info dialog supports keyboard focus, Tab cycling, Escape and return to its opener. Agents respect operator holds and cannot bypass them by claiming another task or changing identity.

## Optional native WezTerm workspace titles

Codorq keeps agent labels inside tmux panes and workspace labels on the outer WezTerm tabs. Native window title bars and macOS Window menus follow those workspace tabs only after you activate the opt-in formatter. See the [setup and rollback guide](WEZTERM_WINDOW_TITLES.md), which ships with the installation. Run `node scripts/wezterm-title-setup.mjs --config-file /absolute/path/to/wezterm.lua` for read-only inspection and a recipe. Compose into the first existing title handler, or call `setup()` only when no handler exists. Source tests and package inclusion do not establish personal configuration activation or native UI validation.
### Focused Settings navigation

Settings is one sidebar destination with four local categories: Workspaces (Workspaces, Groups), Agents (Availability, Skills, Capabilities), Policies (Context), and System (Namespaces, Runtime, Environment, Diagnostics). Only the chosen category’s pages are offered. Legacy Admin bookmarks remain aliases. Namespaces isolate runtime data; managed groups collect workspace membership and holds.

The canonical destination registry in `web/src/shared/destinationRegistry.ts` supplies the shell and local Settings/Cockpit links, breadcrumbs and page manual targets. The Workspaces directory stays reachable under a selected scope; shortcut 2 opens it and reload preserves it. Workspace and group changes preserve applicable destinations; a scoped workspace detail follows the new workspace, or returns to the directory when scope is cleared. Existing task detail identities stay intact. Settings panels remain mounted across local navigation to retain unsaved drafts.
