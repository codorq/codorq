# Codorq Quick Start

Codorq coordinates the coding agent CLIs you already use through one runtime on your machine. A workspace lead plans the work, agents take tasks by role and hand them on, and a different agent reviews and verifies each change.

Set up one workspace and follow a durable task handoff from implementation to independent Git QA in the Cockpit.

## Before you begin

Required for a real multi-agent run:

- Node.js 22.x and npm 10 or newer.
- PostgreSQL 16 or newer. SQLite is available for isolated automated tests and as the historical source for a PostgreSQL import.
- A Codorq runtime started from this checkout or archive.
- At least one supported agent CLI, installed and signed in: Codex, Claude Code, or Antigravity. OpenCode is experimental. Each CLI keeps its own provider account and needs the network access that provider requires; the Codorq runtime, database, and Cockpit run on localhost.

The walkthrough uses four separate agent identities: lead, developer, reviewer, and QA. The number of identities does not depend on the number of agent families. All four can be Claude Code sessions, as in the steps below, or you can mix supported families.

Recommended for terminal-backed agents:

- tmux. It provides pane binding, title updates, and reliable prompt delivery.
- WezTerm as the host terminal. It is a quality-of-life recommendation, not a Codorq runtime requirement.

Agent CLIs, their authentication, MCP configuration, hooks, and shipped family skills are checked by Preflight when those families are configured. Preflight diagnoses readiness; it does not install Node.js, PostgreSQL, tmux, WezTerm, or an agent CLI.

## 1. Install and check the runtime

From a source checkout:

```bash
npm ci
npm run build:all
```

From a release archive, use the root `QUICK_START.md` for archive-specific install instructions. The archive contains built output, so it does not need a source build:

```bash
codorq_version="REPLACE_WITH_VERSION"
unzip "codorq-${codorq_version}.zip"
cd "codorq-${codorq_version}"
npm install --omit=dev
```

If you switch Node.js majors, reinstall dependencies after selecting Node 22.x so native modules use the correct ABI.

## 2. Start Codorq and open the cockpit

Create or choose a local PostgreSQL database. For a self-managed local server, disable SSL explicitly:

```bash
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" \
CODORQ_PG_SSL=false \
npm run postgres:init
```

Start the local runtime:

```bash
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" \
CODORQ_PG_SSL=false \
npm run up
```

Open `http://127.0.0.1:4173/app`. The default MCP endpoint is `http://127.0.0.1:8787/mcp`; health is `http://127.0.0.1:8787/health`.

### Configure Claude Code for the walkthrough

Use an installed and signed-in Claude Code CLI for this example. From the built Codorq directory,
run this command to preview the client setup.

```bash
node dist/index.js agent-setup --agent claude --dry-run
```

Apply the setup after checking the preview.

```bash
node dist/index.js agent-setup --agent claude
```

Setup installs the selected hooks and shipped skills and configures the `codorq` MCP server in
`~/.mcp.json`. Check that the local server entry below appears alongside any other servers.

```json
{
  "mcpServers": {
    "codorq": { "type": "http", "url": "http://127.0.0.1:8787/mcp" }
  }
}
```

Claude Code needs your approval for a server from a `.mcp.json` file: right after setup
`claude mcp list` shows `codorq` as ``⏸ Pending approval (run `claude` to approve)``. Start
`claude` once in the project directory and choose **Use this MCP server**; `claude mcp list` then
no longer shows `codorq` as pending. An unattended start (`claude -p`) does not ask; to make it
independent of client defaults, add `"enabledMcpjsonServers": ["codorq"]` to `~/.claude/settings.json` first.

### Check Preflight before launching

In the cockpit, choose the top-level **Work** section, open its **Plans** tab, then
select the **Preflight** button in the first toolbar. Read the cards under **Execution Environment**:

- **PASS** means every check in that card passed.
- **WARN** means the runtime can continue, but the named optional family, binary, configuration, or
  capability is unavailable. A family you do not intend to use may remain WARN.
- **FAIL** is blocking for that card. Follow the failing row's detail, rerun **Preflight**, and do not
  start a plan that depends on it.
- **system** is the host aggregate. Treat a system FAIL as blocking for every family. Family cards
  are separate: one optional provider's WARN does not make a configured provider unusable.

Preflight reports local configuration, not provider quota or account capacity. A green result is not
a promise that an agent can perform work its provider or account does not permit.
For the walkthrough, check the Claude Code card before opening any agent panes.

## 3. Select or create a workspace

### UI-first path

The launch wizard creates the workspace and its terminal fleet in one operation:

1. Set the header **Workspace** switcher to **All workspaces**, choose **Workspaces** in the
   navigation (the workspace directory), and select **+ Launch workspace**. Do not select an
   existing workspace first.
2. Under **Workspace details**, enter **Title** and an absolute **Primary path**; confirm
   **Namespace** and **Worktree strategy**, then select **Next**.
3. Under **Agent roster**, add four rows. Choose Claude Code as **Family**, assign one **Role**
   per row (`lead`, `dev`, `reviewer`, and `qa`), and enter a unique **Display name** in each row
   (see the callsign note in section 4). Select **Next**. **Launch** currently starts the complete roster; do not
   use **Open now** as a filter for which rows will start.
4. Under **Review and launch**, verify the workspace and roster, then select **Launch**. The wizard
   creates or updates the workspace and starts the complete tmux roster directly; it does not
   display a command to copy.
5. On **Result**, verify **Workspace launched** and the **Bindings** list, then select
   **Open cockpit**. Open **Agents → Roster** to confirm the agents are visible.

To create a workspace without launching a fleet, open **Settings → Workspaces → Workspaces**. In
**New Workspace**, enter **Title** and an absolute **Path**, then select **Create Workspace**.

The equivalent source-checkout command is:

```bash
npm run dev -- workspace-upsert --id sample-workspace --title "Sample workspace" --path ./sample-project
```

The command is source-checkout only. `workspace-upsert` is also available through the MCP action `workspace_upsert` with `workspaceId`, `title`, and `paths`.

### cwd-first path

Manual creation is unnecessary when the current directory already matches a registered workspace
path. Start the agent in that project directory and run `c`: explicit `--workspace` wins;
otherwise Codorq resolves the current working directory to the longest matching registered path.
When several workspaces register that same path, the one whose primary path it is wins, then the one
whose primary path contains the directory; if they are still tied, `c` stops and lists the
candidates instead of guessing (an inherited `CODORQ_WORKSPACE_ID` does not choose between them),
so pass `--workspace` explicitly. Confirm the returned workspace id
before claiming work.

If no registered workspace matches and no workspace override is set, `c` stops. Open
**Settings → Workspaces → Workspaces** and use the **New Workspace** form, or run `workspace-upsert`.
Then retry `c`.

## 4. Connect four separate agents

Use the shipped family skill from `templates/skills/` for the check-ins.

1. If the wizard already launched the four agents in section 3, go to step 2. For manual launch,
   use the workspace-only path in section 3, then start one of these commands per tmux pane
   from the registered project directory.

   - Lead pane — `CODORQ_AGENT_ROLES=lead claude`
   - Developer pane — `CODORQ_AGENT_ROLES=dev claude`
   - Reviewer pane — `CODORQ_AGENT_ROLES=reviewer claude`
   - QA pane — `CODORQ_AGENT_ROLES=qa claude`

2. In each new pane use `c`. If the SessionStart hook prints **Identity Proof**, the agent passes
   it as `identityProof` on its first `workspace_my_work` call. Check that **Agents → Roster**
   shows four distinct agent identities in the same workspace with the intended roles. Use each
   agent's own pane and transport throughout the walkthrough. Codorq gives each agent a callsign,
   such as `cl-sample-alpha`; `agent_register` has no name parameter. A wizard **Display name**
   becomes the callsign only in that form (two letters, a middle part and a final part, such as
   `cl-sample-review`). To use any other name, edit the agent's display name in
   **Agents → Roster**.
3. From the verified lead session, use `workspace_claim_lead` for that workspace and agent.
   Confirm the locked lead in the Cockpit. A `lead` role alone does not claim the workspace.

### Other launch paths

For a manual Codex launch, open a tmux pane in the project directory and run:

```bash
codex --no-daemon
```

Use this for every manual Codex pane, including the first. Managed launches add the flag automatically. Codorq's shared `npm run up` runtime is separate from the Codex daemon; the flag alone does not prove pane ownership or fix Computer Use/MCP binding. See "Codex notify and the shared app-server daemon" in `docs/user/CONFIGURATION.md`, then use the identity and check-in flow below.

The Claude Code role prefix applies to one launch. The SessionStart hook uses the exact role set,
including when it reclaims an existing pane identity. For Codex, name the role in the first
check-in, for example `c as reviewer`. Use the shipped family skill for explicit registration
(`agent_register`) or recovery. A role alone does not prove ownership of a pane or session.

### What plain `c` fills in

`c` is a lightweight `workspace_my_work` refresh after identity is established. It is not a generic startup replacement. For auto-registration, its current defaults are:

- Workspace: explicit `--workspace` wins; otherwise the current project path is resolved first, then `CODORQ_WORKSPACE_ID` is used as a fallback. If neither resolves, `c` stops and asks for a workspace.
- Family: explicit `--family` wins, then `CODORQ_AGENT_FAMILY` or `ASSISTANT_AGENT_FAMILY`. There is no universal family default; auto-registration fails when family cannot be inferred.
- Roles: a typed role request takes precedence over `--roles`, then `CODORQ_AGENT_ROLES` or `CODORQ_AGENT_ROLE`, win. Otherwise reclaimed roles, then launch-roster roles, are reused. If none exist, helper models such as `mini`, `haiku`, `lite`, `nano`, `small`, `spark`, or `flash-lite` receive `docs_dev,maintenance_dev`; other models receive `dev`.
- Model: explicit `--model`, then `CODORQ_AGENT_MODEL` or `ASSISTANT_AGENT_MODEL`; otherwise the runtime leaves model unset. For Claude, the hook payload model comes before those variables at session start, and the Stop hook then follows a mid-session `/model` switch from the session transcript (`metadata.modelSource` records which).
- Identity: an active matching session is reused when possible. A new session is registered with the supplied family and session id; without a session id, the runtime uses its logical resume path. Pane binding is automatic only when the terminal is in tmux.
- Lead: plain `c` does not claim the lead. Use explicit lead intent and `workspace_claim_lead` when this terminal is meant to lead.

Source-checkout examples. Run each line from that agent's own pane; one line registers one identity, and the walkthrough needs all four roles as separate identities. The families shown are examples: any supported family can hold any role.

```bash
npm run dev -- c --workspace sample-workspace --family codex --roles lead
npm run dev -- c --workspace sample-workspace --family claude --roles dev
npm run dev -- c --workspace sample-workspace --family claude --roles reviewer
npm run dev -- c --workspace sample-workspace --family codex --roles qa
```

The MCP equivalent refresh is `workspace_my_work({ workspaceId, agentId })`. Use the exact tool name exposed by the connected MCP client; do not invent a shell alias for it.

## 5. Run one Git task through independent QA

For this source-checkout walkthrough, install Git and use a disposable repository with a
committed `README.md` as the path registered for `sample-workspace`. Start with a different
README title and use the four agents from the preceding steps.

1. In **Tasks**, create a task to set the first line of `README.md` to `# Sample project`.
   Use that exact first line as the acceptance criterion and the following command as the test plan.
   Record the task ID and let the lead release it to `ready` when actionable.

   ```bash
   test "$(head -n 1 README.md)" = '# Sample project'
   ```

2. The developer runs `c`, claims that task, and makes and commits the change on a branch in an
   isolated worktree. Record the branch, worktree path, and full commit ID from `git rev-parse HEAD`
   as task evidence (branch and commit in `metadata.evidence`). Run the planned check and move the
   task to `ready_for_review`.
3. The separate reviewer claims `review_in_progress` and checks the diff at that exact commit
   against the criterion and plan. Record the review and any findings. When the criteria are met,
   move the task to `ready_for_qa`; the runtime records the approved commit as
   `metadata.reviewedCandidate.commit`.
4. The separate QA agent reads the same task with `task_get` and `detail: "full"`, claims
   `qa_in_progress`, and checks out the reviewed commit in a clean QA worktree. Verify that
   `git rev-parse HEAD` equals the full reviewed ID, then run the README check there.
5. QA records a structured result and routes Git work to `tested`; only an explicitly non-Git task with an accepted same-task result closes directly at `done`. A failed check routes to `qa_failed` for another pass.
   In `qa_result_add`, use the workspace ID, task ID and QA agent's own ID. Record the actual
   checks and set `candidateCommit` to the full commit ID that QA checked. If a matching PASS
   leaves the task in `qa_in_progress`, move it to `tested` with `task_update`.
6. Open the same task in the Cockpit. Confirm `tested` and open the QA result to verify its PASS
   names the reviewed commit. `tested` records independent acceptance of that Git candidate.
   `done` means the task's required delivery and closure steps are complete.

The agents use `workspace_my_work` to check in, `task_update` to record evidence and change stages,
and `review_finding_create` to record review findings. The task, review and QA result are durable
records in the Cockpit.

## 6. Pause, resume, and automated wakes

To stop new claims while keeping the workspace data available, set its operational status to `paused` in the cockpit or with the MCP action:

```text
workspace_set_status({ workspaceId: "sample-workspace", status: "paused" })
```

End the pause by setting `status: "active"`. Use `draining` when existing work should finish while new claims stop. These are workspace controls; an execution plan also has separate Start, Pause, Resume, and Stop controls in **Plans**.

An automated `codorq-wake:` prompt is runtime-originated attention. It asks the registered terminal to perform the same lightweight check-in as `c`, subject to the runtime’s input-safety rules. A runtime wake is not operator-typed text and cannot replace or overwrite text an operator is composing. A person may type `c` to perform a check-in; do not treat an unsolicited `codorq-wake:` line as proof that a human requested a change.

For worker and lead scan cadence, holds, delivery versus acknowledgement, and Logs troubleshooting, see [Automatic Worker And Lead Wakes](USER_MANUAL.md#automatic-worker-and-lead-wakes).

For model, role, pane, session, quota, restart, backup, and approval changes, use the
[Operator Lifecycle And Recovery](USER_MANUAL.md#operator-lifecycle-and-recovery) table. The manual
ships with the release archive, so that table is available from an extracted ZIP as well as from a
source checkout.

Before a deliberate runtime, tmux, terminal, or machine restart, follow the complete
[Planned Maintenance Or Machine Restart](USER_MANUAL.md#planned-maintenance-or-machine-restart)
checklist. In short: pause or drain routing, checkpoint every required agent, exit agent CLIs, stop
the runtime last, start it first after boot, rebind the exact lead and worker identities from their
own panes, verify the roster and task assignments, and only then resume routing. Do not run `c` or
unlinked `agent_register` blindly in every restored pane.

## 7. Why tmux and WezTerm are recommended

The shortest terminal setup is:

```bash
tmux new -A -s codorq-sample -c "$PWD"
```

Run the runtime from one pane, start the lead and worker CLIs in other panes, and register each from its own pane. tmux is required for pane-level binding, title repair, and runtime prompt delivery. The core MCP workflow can run without tmux, but it has no pane control or prompt injection. WezTerm supplies a comfortable multi-pane host and synchronized tab titles; another terminal can host tmux, so WezTerm is optional.

## 8. Windows 10 and 11

The full operator path on Windows is **WSL 2**, not a native Windows terminal. It is expected to work but not verified for 1.0:

1. Enable [WSL 2](https://learn.microsoft.com/windows/wsl/install) and install a Linux distribution from an elevated PowerShell:
   `wsl --install -d Ubuntu`. See Microsoft’s instructions for the requirements and manual installation path.
2. Run Node.js, PostgreSQL, Codorq, tmux, and every agent CLI inside the same WSL distribution.
3. Keep active repositories on the
   [WSL Linux filesystem](https://learn.microsoft.com/windows/wsl/filesystems) (for example
   `~/work/project`), not under `/mnt/c`, for predictable permissions and filesystem performance.
4. Open the cockpit from Windows at `http://127.0.0.1:4173/app`; WSL forwards the loopback port.
5. Run **Work → Plans → Preflight** inside that environment, then launch the agent in
   the same distribution and type `c`.

Native Windows is not a supported full terminal-control path: tmux pane binding, Unix-socket channel
transport, automated pane wakes, and planned-restart pane recovery require the WSL/Linux
environment. A named pipe may be used for bounded native channel development tests, but that does
not constitute support for the full operator workflow.

## 9. Upgrade an existing installation

Preserve `CODORQ_DIR` and the PostgreSQL database. Install the new version in a separate directory
and inspect its migration status before starting it.

1. Set active workspaces to `draining` (`workspace_set_status`) and let current work finish.
2. Follow [Backup and Restore](BACKUP_AND_RESTORE.md) before replacing files. Keep both the database
   dump and a copy of `${CODORQ_DIR:-~/.codorq}`.
3. Stop the old runtime, extract the new release into a separate directory, and install its
   production dependencies there.
4. With the same `CODORQ_DIR` and PostgreSQL connection settings as the old runtime, run
   `npm run db:status`, apply only pending migrations with `npm run db:migrate`, then run
   `npm run db:status` again and confirm none remains pending. Do not create a replacement database.
5. Preview hook changes with `node dist/index.js hooks-install --dry-run` and preserve existing
   wrapper integrations and unrelated client settings. Reinstall hooks from the new directory
   with `node dist/index.js hooks-install` after checking the proposed wiring, confirm
   `node dist/index.js hooks-doctor` reports `ok: true`, and resynchronise skills with
   `node dist/index.js skills-sync --agents <families you use>`.
6. Start the new runtime with `npm run up` and follow the canonical
   [Operator Lifecycle And Recovery](USER_MANUAL.md#operator-lifecycle-and-recovery) row for
   **Backup, upgrade, migration, or restore**. Do not trust pre-upgrade pane ids as current evidence.
7. Confirm MCP health, run **Work → Plans → Preflight**, inspect **Agents → Roster**,
   and type `c` once in each resumed agent pane before returning the workspace to `active`.

If step 4 applied migrations, do not start the old version against the migrated database. To roll back, stop the new runtime,
restore the database dump and the `CODORQ_DIR` copy from step 2, and start the old directory against
the restored data. Keep the old directory and the backup until the new installation is verified.

## 10. Copyable setup prompts

Prompt for a capable agent preparing a machine:

```text
Prepare this Codorq checkout for a local multi-agent run. Read docs/user/QUICK_START.md first; in a source checkout also read docs/user/GETTING_STARTED.md. Use Node.js 22.x from .nvmrc, install dependencies, verify PostgreSQL 16+, tmux, and the agent CLI I name, then run npm run build:all and the local PostgreSQL initialization flow. Use only the MCP endpoint and relative project paths from this checkout. Run Preflight and report every failure without inventing a pass. Do not store secrets in Codorq memory, tasks, channels, or diagnostics.
```

Prompt for a workspace lead bootstrapping a first fleet:

```text
Bootstrap one Codorq workspace from the shipped instructions in templates/skills/codorq. In a source checkout, also consult docs/user/GETTING_STARTED.md. Create or select the workspace, explicitly register one lead and one worker with their actual family and roles, claim the lead deliberately, create one small ready task with acceptance criteria and a test plan, and route the task through implementation, review, and QA. Keep tasks as the source of truth and record evidence at every handoff. Do not publish or change release visibility.
```

## Command reference

Commands marked **source** require the TypeScript checkout and development dependencies. MCP actions are conceptual calls through the configured MCP client, not shell commands.

| Need | Command or action | Notes |
| --- | --- | --- |
| Install source | `npm ci` | Source checkout. |
| Build source and UI | `npm run build:all` | Required after source changes. |
| Initialize PostgreSQL | `npm run postgres:init` | Add `CODORQ_PG_SSL=false` for self-managed local PostgreSQL. |
| Start runtime and UI | `npm run up` | Starts MCP, cockpit, channels, and runtime services. |
| Health check | `curl http://127.0.0.1:8787/health` | Read-only HTTP check. |
| Preflight | Cockpit **Work → Plans → Preflight** | Checks configured binary, config, auth, MCP, and skills. |
| Lightweight check-in | `npm run dev -- c --workspace <id> --family <family>` | Source; family is needed if auto-registration cannot infer it. |
| Workspace list | `npm run dev -- workspace-list` | Source. |
| Workspace resolve | `npm run dev -- workspace-resolve --project <path>` | Source; resolves by project path. |
| Workspace/task status | MCP `workspace_my_work`, `task_get`, `task_list_by_status` | Use exact exposed MCP tool names. |
| Pause/resume workspace | MCP `workspace_set_status` with `paused` or `active` | `draining` stops new claims while current work finishes. |
| Review and QA | MCP `review_finding_create`, `review_finding_update`, `qa_result_add` | Structured evidence, not chat-only approvals. |
| Diagnostics | `npm run dev -- diagnostics --issue` | Source; writes a local sanitized issue draft. Review before sharing. |
| Feedback bundle | `npm run dev -- feedback` | Source; writes a local reviewable bundle. Nothing uploads automatically. |
| Cockpit | `http://127.0.0.1:4173/app` | Local operator UI. |
| Logs | Inspect **Plans** run logs or `CODORQ_DIR` runtime logs | Paths are local configuration; do not paste secrets. |
| Clean shutdown | Press `Ctrl-C` in the runtime terminal | Stop agent CLIs and the tmux session separately when finished. |

## Public-safety checklist

Use placeholders such as `<workspace-id>`, `<session-id>`, `<path>`, and `<version>` in examples. Keep credentials in environment variables or a local secret manager. Do not put personal filesystem paths, private recipient names, tokens, internal history, or release-delivery state in documentation, task text, or diagnostics.

For source-checkout-only detail, continue with `docs/user/GETTING_STARTED.md`, `docs/user/CONFIGURATION.md`, and `docs/user/TOOLS_REFERENCE.md`.


### Scoped operator holds

Use Cockpit **Operator holds** for runtime/Group scope, Workspace Control for one workspace, or Admin Overview for any scope. Review the target and family selection before confirming. Draining prevents new work while existing claims reach a safe handoff; paused means no covered work remains in flight. Source scope, families, reason and in-flight count remain visible. Resume ends only the selected hold; inherited holds and other workspace/family/agent/release controls remain in force. See [Operator holds](USER_MANUAL.md#operator-holds).
