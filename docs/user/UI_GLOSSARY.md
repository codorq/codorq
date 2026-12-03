# Codorq Operator UI Glossary

This document defines the canonical terminology and information architecture used across the Codorq Operator Console, route URLs, UI headings, breadcrumbs, and operator guides.

---

## 1. Primary Sections

The operator console organizes all workspace operations into seven primary sections, listed in the left navigation and reachable with numeric keyboard shortcuts (`1` through `7`):

| Key | Section | Hash Route | Description |
|-----|---------|------------|-------------|
| `1` | **Cockpit** | `#home` (or `#cockpit`) | High-level situational awareness, operator action inbox, scoped Metrics and release progress, and active task inspectors. |
| `2` | **Work** | `#workspaces` | Workspace directory, task inventory, review & QA gates, releases, and execution plans. |
| `3` | **Agents** | `#agents` | Fleet presence, active agent roster, capability profiles, live pane bindings, and team messaging. |
| `4` | **Observability** | `#live` | Events and preserved technical channel history, Timeline and searchable runtime/daemon Logs. |
| `5` | **Settings** | `#admin` | System-level workspace group management, agent policy configuration, and workspace intake. |
| `6` | **Help** | `#help` | The documentation this installation ships: getting started, the user manual, configuration, agent and wake guidance, troubleshooting and release notes. Also linked from the header. |
| `7` | **Knowledge** | `#memory` | Memory explorer across workspaces. |

---

## 2. Navigation Architecture & Relocated Surfaces

### Shell
- **Header**: the brand, one **Workspace** switcher and a separate **Group** switcher, and **Settings**. `All workspaces` opens the global Cockpit; choosing a workspace opens its scoped Cockpit. The switcher is the only visible label of the selected workspace: breadcrumbs, headings and toolbars do not repeat it.
- **Settings**: a disclosure holding **Namespace**, **Manage groups** and **Theme**. It opens on click, closes on Escape (focus returns to the trigger) or a click outside, and shows the current namespace when more than one exists.
- **Workspace context bar**: once the header switcher scrolls out of view, a compact bar with the same switcher and the current view takes its place at the top of the content; the off-screen header switcher leaves the keyboard and screen-reader order until it is visible again.
- **Navigation**: one left navigation replaces the former primary, section and workspace tab strips. Every entry is a real link (reload, bookmark, open in a new tab) and the current one carries `aria-current="page"`. Below 960 CSS pixels the navigation collapses behind **Menu**.

### Workspace (selected workspace)
- **Workspaces** (`#workspaces`, nothing selected): the workspace directory with **+ Launch workspace**. It is a selection state, not a second dashboard; the all-workspaces dashboard is Cockpit.
- **Cockpit** (`?workspaceId=<id>#home`): release progress, operator decisions, current execution, and meaningful blockers in one bounded entry. Legacy workspace Overview links redirect here.
- **Metrics** (`#home/metrics`): scoped counts, task evidence and workflow history. Old `#workspaces/<id>/metrics` links redirect here with workspace scope.
- **Memory & briefs**, **Conversation** and **Control** (`#workspaces/<id>/<view>`): the selected workspace's own views. Its roster is available under **Agents → Roster** with the workspace selected.

**Work → Tasks → Board** (`#tasks/board`) shows seven lanes: **Backlog** = draft/ready, **In progress** = in_progress, **Blocked** = blocked, **Review** = ready_for_review/review_in_progress/changes_required, **QA** = ready_for_qa/qa_in_progress/qa_failed, **Integration** = tested, **Completed** = done/cancelled. Lane buttons always show totals and expand or collapse their cards. Completed and empty lanes start collapsed; Backlog also starts collapsed while work is in progress. Each card retains its exact status, priority, owner and blockers. Open a card by click, Enter or Space for the task inspector; drag to a named status target for an allowed transition. Findings and QA are in a collapsible disclosure alongside Task flow, moving below it on screens narrower than 1280px.

### Work (`#workspaces`)
- **Tasks** (`#tasks`): The searchable task inventory: triage, release hierarchy rails, status filters, and task inspector drawer. It follows the selected workspace.
- **Review & QA** (`#tasks/review`): Structured review finding queues and independent QA gate approvals.
- **Plans** (`#plans`): Multi-agent execution plans, preflight runtime checks, and orchestrated run logs. *(Relocated from Observability → Executions; legacy `#executions` deep links redirect automatically).*
- **Releases** (`#tasks/releases`): Release scope, execution policy, status and membership.

### Agents (`#agents`)
- **Roster** (`#agents`): Active agent instances, family/model details, assigned tmux pane bindings, heartbeats, and token capacity gauges.
- **Messages** (`#messages`): Operator-to-agent inbox and workspace communication threads. *(Relocated from Observability → Channels; legacy `#channels` deep links redirect automatically).*
  - **Transport Config**: Secondary low-level socket server status, socket path configuration, and raw topic browser.

### Observability
- **Events** (`#events`): scoped runtime events and read-only technical channel history, including original integrity messages. History is separate from current actionable Cockpit decisions.
- **Timeline** (`#live`): Live streaming event feed capturing task state transitions, memory captures, and agent activity.
- **Logs** (`#logs`): Structured runtime daemon and MCP server logs with severity filtering and search.

---

## 3. Core Terminology

### Group (Workspace Group)
- **Definition**: A managed collection with a stable group ID and explicit workspace membership. A group is independent of a storage namespace.
- **Scope**: `?groupId=<id>#home` selects its member workspaces within the current namespace. Choosing a workspace focuses that workspace; choosing a Group clears workspace/release selection. Missing or archived groups show an explicit unavailable state.
- **UI Label**: **Group**. **Namespace** remains a separate Settings control.
- **Copy Standard**: Plain language such as "Single workspace group" or "N workspace groups available" rather than implementation jargon like "Launch-scoped workspace group".

### Workspace Scope
- **Definition**: The specific active workspace currently filtering the console data (via the global workspace picker in the top bar).
- **Options**: Either a specific selected workspace or "All workspaces".

### Action Inbox Queues
- **Needs you** shows operator decisions and requests for clarification.
- **Lead is handling** shows active lead and runtime items.
- **Feed** shows recent execution and workspace activity.

### Task Filter Presets
- **Supporting tasks hidden**: Triage filter preset for hiding supporting work from the operational list.

---

## 4. URL Compatibility & Redirect Map

The Cockpit recognizes these legacy links:

| Legacy Route | Canonical Target | Behavior |
|--------------|------------------|----------|
| `#observability` | `#live` | Redirects to Observability → Timeline. |
| `#home/activity` / `#cockpit/activity` | `#events` | Opens Observability → Events, preserving query scope. |
| `#activity` | `#live` | Opens Observability → Timeline. |
| `#executions` / `#executions/*` | `#plans` / `#plans/*` | Redirects to Work → Plans. |
| `#channels` / `#channels/*` | `#messages` / `#messages/*` | Redirects to Agents → Messages. |
| `#cockpit` | `#home` | Normalizes to Cockpit → Home. |
| `#workspaces/<id>` / `#workspaces/<id>/overview` | `?workspaceId=<id>#home` | Opens scoped Cockpit. The route workspace wins over a conflicting query; release and other filters are retained. `#workspaces/<id>/board` still opens Task flow; other focused suffixes retain their routes. |

## Focused Settings navigation

Settings replaces the Admin sidebar destination. Four local categories organize focused pages: Workspaces, Agents, Policies, System. `#admin/<section>` remains a legacy alias of `#admin/<category>/<section>`. Namespaces belong to System and are distinct from membership Groups in Workspaces. The destination registry lives in `web/src/shared/destinationRegistry.ts`.
