# Codorq Quick Start

Codorq coordinates the coding agent CLIs you already use through one runtime on your machine. A lead agent plans the work. A developer makes the change, a separate reviewer checks it and a QA agent tests the reviewed commit.

One agent can track tasks and save decisions. Independent review and QA require additional agents by default. This walkthrough uses four sessions in `tmux` so you can follow a durable task handoff from implementation to independent Git QA in the Cockpit.

1. Start the runtime, create a workspace and connect your agents (steps 1–4).
2. If you have two sessions connected to the same project, you can optionally [save a decision in one session and find it in another](MEMORY_STATUS.md#try-a-decision-across-sessions).
3. Follow a change through review and QA, then try the next handoff (steps 5–6).

## Before you begin

Required before first use for the walkthrough:

- Node.js 22.x (`>=22 <23`, `.nvmrc`) and npm 10 or newer.
- PostgreSQL 16 or newer. SQLite is for isolated automated tests and one-way historical import only, never for the live runtime.
- Git and a disposable local Git repository with a committed `README.md` (used as the registered workspace primary path in the walkthrough).
- `tmux` and standard process tools (`pgrep`, `ps`, `lsof`) for pane binding, title updates, reliable prompt delivery, and process ownership checks.
- Sign in to the CLIs you plan to use. The example uses four distinct Claude Code sessions (`claude`). You can use Codex (`codex --no-daemon`) or Antigravity (`agy`) alone or in combination with other supported families. OpenCode is experimental and unverified for 1.0. Each CLI keeps its own provider account and needs the network access that provider requires; the Codorq runtime, database, and Cockpit run on localhost.

Scope of basic non-terminal MCP: core MCP operations (tasks, review findings, QA results, memory, and channels) run without `tmux`, but without `tmux` there is no pane binding, title repair, or automated wake delivery, and terminal-independent actor identity is not shipped in 1.0.

The walkthrough uses four separate agent identities: lead, developer, reviewer, and QA. The number of identities does not depend on the number of agent families. All four can be Claude Code sessions, as in the steps below, or you can mix supported families.

Recommended host terminal:

- WezTerm as the host terminal. It is a quality-of-life recommendation, not a Codorq runtime requirement.

**Preflight vs. authenticated client check-in:** **Work → Plans → Preflight** checks local binaries, authentication, MCP configuration, hooks, and shipped family skills on the host; it does not install prerequisites or prove a live session is bound. An **authenticated client check-in** (`c` / `workspace_my_work`, passing `identityProof` when required) binds a live agent session inside its own pane/transport and proves that agent's runtime identity.

## 1. Install and check the runtime

Codorq 1.0 ships as source. If you already have a checkout, open its root directory and start with `npm ci`.

```bash
git clone https://github.com/codorq/codorq.git
cd codorq
npm ci
npm run build:all
```

If you switch Node.js majors, reinstall dependencies after selecting Node 22.x so native modules use the correct ABI.

## 2. Start Codorq and open the cockpit

Codorq does not read `.env` files automatically. Export your database connection and TLS settings in the shell before running `postgres:init`, `up`, and any subsequent workspace CLI commands (and export the same values in any second shell you open for CLI commands such as `workspace-upsert`).

Replace `<pg-user>:<pg-password>` with an **existing PostgreSQL login** that can connect to the maintenance database (`postgres`, or `template1` if the target database is `postgres`) and run migrations on the target database. `npm run postgres:init` never creates a login role: it requires `CREATEDB` only if the target database does not yet exist; otherwise pre-provision the target database with migration permissions for that login. Its initial maintenance-database check uses the `CODORQ_PG_URL` connection string directly (use URL TLS parameters such as `?sslmode=verify-full` for TLS-configured servers), while `CODORQ_PG_SSL` configures `db-migrate`, `up`, and workspace CLI commands.

Use `CODORQ_PG_SSL=false` **only** for a trusted local/loopback self-managed PostgreSQL server without a TLS certificate; keep the default `CODORQ_PG_SSL=true` (verified TLS) for any TLS-configured or managed PostgreSQL server:

```bash
export CODORQ_PG_URL="postgres://<pg-user>:<pg-password>@localhost:5432/codorq"
export CODORQ_PG_SSL=false
npm run postgres:init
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

### Choose an MCP tool profile

The standard setup connects to `http://127.0.0.1:8787/mcp` and lists the full tool catalogue
(`legacy-full`). The profile is selected when the coding client opens its MCP connection.

Use the full catalogue for the complete onboarding walkthrough below. The smaller
`core` profile is an opt-in option for targeted experiments. In public 1.0, it lists
26 tool definitions instead of 85. Each definition includes a name, description and
input schema. Sending fewer definitions can leave the model more room for project
context. Actual token savings depend on how the client loads and exposes MCP tools.

| To use | HTTP client URL | Stdio server arguments |
| --- | --- | --- |
| Full workflow and compatibility | `http://127.0.0.1:8787/mcp?profile=legacy-full` | `mcp --profile legacy-full` |
| Targeted trial of the smaller tool list | `http://127.0.0.1:8787/mcp?profile=core` | `mcp --profile core` |

If you use `agent-setup`, pass the chosen HTTP URL with `--mcp-url`. You can also edit
the existing Codorq entry in the client configuration. Reconnect or start a fresh MCP
session after changing profiles.

For a one-off Codex trial, run each command from the project directory in a separate
agent pane. The override applies only to that launch of Codex.

```bash
# Smaller tool list for a targeted trial
codex --no-daemon -c 'mcp_servers.codorq.url="http://127.0.0.1:8787/mcp?profile=core"'

# Full catalogue for an agent that needs the complete workflow
codex --no-daemon -c 'mcp_servers.codorq.url="http://127.0.0.1:8787/mcp?profile=legacy-full"'
```

Both agents can use the same Codorq runtime. Use the full catalogue for initial
registration and the onboarding walkthrough. If you want to test the smaller list
with an already registered agent, end its current Codex process and resume the same
conversation with the override on `codex resume`. The two launches above set their
MCP profiles independently.

The agent normally sees the tools listed for its current connection. In a named profile,
`codorq_capabilities` lists profile names and the tools advertised by the current one.
First registration, shared memory search and lead planning use tools outside today's
`core` list. For directed experiments, section 3 of `docs/user/PUBLIC_PRODUCT_CONTRACT.md`
in the source repository lists the profile groups that add those tools. A complete
workflow with a smaller catalogue is a future release goal, subject to installed-client
verification. Profiles leave Codorq's permission and role checks in force.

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
For the Claude Code example, check that the system and Claude Code cards pass before opening agent panes. If you choose a different setup, check the system card and the cards for the families you plan to use. A Codex-only team does not need a Claude Code account.

## 3. Select or create a workspace

If you need a sample repository, run this once in a macOS, Linux or WSL shell. Use the absolute path on the last line as the workspace’s Primary path. The commands create a fresh directory and leave your current checkout and global Git settings alone.

```bash
(
  set -e
  project=$(mktemp -d "$HOME/codorq-sample.XXXXXXXX")
  git init -b main "$project"
  cd "$project"
  echo '# First draft' > README.md
  git add README.md
  git -c user.name='Sample User' -c user.email='sample@example.com' commit -m 'Add sample README'
  pwd -P
)
```

**Which model should lead?** Choose one of your strongest planning models for the lead. Look for an agent that spots dependencies, breaks down unclear requests and knows when to ask for help. Match the other models to the work, too. Reviewing or testing a complex change can be as demanding as writing it.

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

The equivalent source-checkout command (run in a shell with the same exported `CODORQ_PG_URL` and `CODORQ_PG_SSL` settings from section 2) is:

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

With two agents connected, you can already [save a decision in one session and find it in another](MEMORY_STATUS.md#try-a-decision-across-sessions).

## 5. Run one Git task through independent QA

Use the disposable Git repository with a committed `README.md` from **Before you begin** as the path registered for `sample-workspace`. Start with a different README title and use the four agents from the preceding steps.

1. In **Tasks**, create a task to set the first line of `README.md` to `# Sample project`.
   Use that exact first line as the acceptance criterion and the following command as the test plan.
   If you also plan to close the task locally after QA without a remote push, declare `completionPolicy: "git"` and the local `deliveryPolicy` (`targetRef` set to your actual local target branch, e.g. `refs/heads/main`, and `requires: []`) at task creation **before** releasing to `ready` and before QA.
   Record the task ID and let the lead release it to `ready` when actionable.

   ```bash
   test "$(head -n 1 README.md)" = '# Sample project'
   ```

2. The developer runs `c`, claims that task, and makes and commits the change on a branch in an
   isolated linked worktree. Record the exact `metadata.worktreePath` alongside `evidence.worktreePath`,
   `evidence.branch`, and the full commit ID from `git rev-parse HEAD` (`evidence.commit`) before
   moving the task to `ready_for_review`. Run the planned check first.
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

### Separate local delivery example (`tested` → `done`, no remote push)

The walkthrough goal above ends at QA PASS (`tested`). To close that local Git task at `done` without pushing to a remote, the task needs `completionPolicy: "git"` and `deliveryPolicy: { repository: "workspace", targetRef: "refs/heads/main", requires: [] }` declared before QA. Any branch can be the target; the steps below read the recorded value. Run steps 2 to 4 in one shell. Step 4 also needs the same `CODORQ_PG_URL` and `CODORQ_PG_SSL` exports as section 2.

1. From the integration owner's session, read the accepted task with `task_get` (`detail: "full"`) and note:
   - `taskId`;
   - `metadata.deliveryPolicy.targetRef`, the configured target;
   - `metadata.acceptedCandidate.commit` and `metadata.acceptedCandidate.qaResultId`;
   - `metadata.worktreePath`, the recorded task worktree;
   - `metadata.assignedAgentId`, the current integration owner. QA routes `tested` work to its implementer, but after a lead reassignment or recovery the owner is the reassigned agent, not `lastImplementerAgentId`. Only the lead reassigns `tested` work.

   While the task is `tested`, claim the serial integration lane as that owner (the lead may claim it for the owner):
   `task_update({ taskId, actorAgentId: "<metadata.assignedAgentId>", metadata: { deliveryReceipt: { integration: { state: "in_progress" } } } })`.
   Read the task again and confirm that `metadata.integrationLane.holderAgentId` is the owner. A claim is refused, naming the holder, while another task in the workspace holds the lane.
2. Set the values in the primary sample repository, then integrate the exact accepted commit onto the target branch. The integration block runs only when the primary checkout has exactly the target branch checked out and has no uncommitted changes. `git merge` fast-forwards when possible and otherwise creates a merge commit. Nothing is pushed:

   ```bash
   sampleRepoRoot="/path/to/sample-project"   # workspace primary path, not the task worktree
   targetRef="refs/heads/main"                # metadata.deliveryPolicy.targetRef
   acceptedCommit="<acceptedCandidate.commit>"
   ```

   ```bash
   test "$(git -C "$sampleRepoRoot" symbolic-ref --quiet HEAD)" = "$targetRef" &&
     test -z "$(git -C "$sampleRepoRoot" status --porcelain)" &&
     git -C "$sampleRepoRoot" merge --no-edit "$acceptedCommit" ||
     { echo 'Integration stopped: use a clean primary checkout on the target branch, or resolve the merge.' >&2; false; }
   ```

   If another branch is checked out, switch the clean primary checkout first with `git -C "$sampleRepoRoot" switch "${targetRef#refs/heads/}"`. After a merge conflict, run `git -C "$sampleRepoRoot" merge --abort` and stop.
3. Verify the integration from any directory. The block resolves `targetRef` once to an immutable `targetCommit`, checks that `acceptedCommit` is its ancestor, and reads the first line of `README.md` from that same commit, not from a working tree. Each check runs only after the previous one passed. The block does not rely on `set -e`, and a failure never closes your shell:

   ```bash
   targetCommit="$(git -C "$sampleRepoRoot" rev-parse --verify --quiet "$targetRef^{commit}")" &&
     git -C "$sampleRepoRoot" merge-base --is-ancestor "$acceptedCommit" "$targetCommit" &&
     git -C "$sampleRepoRoot" cat-file -e "$targetCommit:README.md" &&
     test "$(git -C "$sampleRepoRoot" show "$targetCommit:README.md" | sed -n 1p)" = '# Sample project' &&
     echo "Delivery verified: targetCommit=$targetCommit" ||
     { echo 'Delivery check FAILED: do not close the task.' >&2; false; }
   ```

   The check fails if the target ref does not resolve, `README.md` is missing in `targetCommit`, `acceptedCommit` is not an ancestor, or the title differs. Record this `targetCommit` in step 5. Do not move the target branch before the close: the lead's close requires `targetRef` to still point at it. With `requires: []` no push is recorded, so no remote-tracking ref is checked.
4. As the integration owner, retire the task worktree from outside it. The dry run reports every refusal without changing anything; only then does the real run remove the worktree, keep its branch and record `cleanup.state: "retired"`:

   ```bash
   codorqRoot="/path/to/codorq"                 # built Codorq runtime checkout
   taskId="<taskId>"
   ownerAgentId="<metadata.assignedAgentId>"    # integration owner holding the lane
   worktreePath="<metadata.worktreePath>"
   cd "$sampleRepoRoot" &&
     node "$codorqRoot/dist/index.js" task-worktree-retire --workspace sample-workspace --task "$taskId" --agent-id "$ownerAgentId" --path "$worktreePath" --dry-run &&
     node "$codorqRoot/dist/index.js" task-worktree-retire --workspace sample-workspace --task "$taskId" --agent-id "$ownerAgentId" --path "$worktreePath"
   ```

   The command refuses unless the agent is the active integration owner of a task holding the lane, and the path is the task's recorded worktree inside that same agent's worktree directory. After the lead reassigns integration to an agent other than the one whose directory holds the worktree, the command refuses both agents. The lead then either reassigns the task back to the worktree's owner for this step or records an approved `retained` cleanup. That worktree must have the accepted branch checked out at the accepted commit, be clean, not be used by another open task, and contain no process's working directory: exit an agent session or shell that still runs inside it. In a source checkout, the complete conditions are under **Delivery completion contract → Worktree cleanup** in `docs/user/TOOLS_REFERENCE.md`. Afterwards `task_get` shows `metadata.deliveryReceipt.cleanup` with `state: "retired"`. Use `no_worktree` only when no worktree was created; `retained` requires explicit lead retention approval.
5. From the verified lead session, close the task. The write replaces the whole `deliveryReceipt`, so copy the `cleanup` object recorded in step 4 unchanged:

   ```text
   task_update({
     taskId: "<taskId>",
     actorAgentId: "<lead agent id>",
     status: "done",
     metadata: {
       deliveryReceipt: {
         candidate: { commit: "<acceptedCandidate.commit>", qaResultId: "<acceptedCandidate.qaResultId>" },
         integration: { targetRef: "<deliveryPolicy.targetRef>", targetCommit: "<targetCommit from step 3>", method: "ancestor" },
         cleanup: <metadata.deliveryReceipt.cleanup from task_get, with state "retired">
       }
     }
   })
   ```

   The runtime re-reads the target ref and ancestry in the workspace repository. It refuses the close if the target moved, the candidate or QA result differs, or the recorded worktree still exists.
6. Open the task in the rendered **Cockpit** (`http://127.0.0.1:4173/app`) and verify it renders as `done` with `deliveryReceipt.candidate.commit` matching `acceptedCandidate.commit`, `deliveryReceipt.integration.targetCommit` matching the target branch HEAD, and `acceptedCandidate.commit` verified as an ancestor of `targetCommit` (for both fast-forward and merge commits).

## 6. Pause, resume, and automated wakes

### See the next handoff

1. Create another small task like the one in step 5 and ask the lead to make it `ready`. Keep the developer and reviewer in separate sessions. For automatic wakes, use supported clients in bound tmux panes and keep the workspace active.
2. When the developer submits the commit for review, leave the reviewer idle with an empty prompt. A wake asks the reviewer to check in. Allow a few minutes. By default, routine scans for idle workers are spaced four minutes apart. You can also type `c` yourself, including in a plain terminal.
3. Open the task in the Cockpit. Look for the reviewer claiming the task (`review_in_progress`) and a review of the submitted commit. A wake alone only shows that the runtime sent a prompt. If the reviewer requests changes, follow the finding back to the developer and check which commit returns for review.

### Pause or resume the workspace

To stop new claims while keeping the workspace data available, set its operational status to `paused` in the cockpit or with the MCP action:

Pause:

```text
workspace_set_status({ workspaceId: "sample-workspace", status: "paused" })
```

Resume, ending the pause:

```text
workspace_set_status({ workspaceId: "sample-workspace", status: "active" })
```

Use `draining` when existing work should finish while new claims stop. These are workspace controls; an execution plan also has separate Start, Pause, Resume, and Stop controls in **Plans**.

An automated `codorq-wake:` prompt is runtime-originated attention. It asks the registered terminal to perform the same lightweight check-in as `c`, subject to the runtime’s input-safety rules. A runtime wake is not operator-typed text and cannot replace or overwrite text an operator is composing. A person may type `c` to perform a check-in; do not treat an unsolicited `codorq-wake:` line as proof that a human requested a change.

For worker and lead scan cadence, holds, delivery versus acknowledgement, and Logs troubleshooting, see [Automatic Worker And Lead Wakes](USER_MANUAL.md#automatic-worker-and-lead-wakes).

For model, role, pane, session, quota, restart, backup, and approval changes, use the
[Operator Lifecycle And Recovery](USER_MANUAL.md#operator-lifecycle-and-recovery) table.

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

1. Set active workspaces to `draining` (`workspace_set_status`) and stop the runtime, agent CLIs, and any other writers before backing up.
2. Follow [Backup and Restore](BACKUP_AND_RESTORE.md) while writers are stopped to create a canonical matched backup (timestamped directory with `codorq.pg.dump`, `CODORQ_DIR` copy, SHA-256 checksums, and manifest), and verify it on an **isolated target** before applying migrations (distinct from operator-approved live recovery).
3. Preserve the old checkout directory untouched until the new installation is verified. Prepare the updated source checkout in a **separate** directory and install and build it from source (`npm ci` and the build scripts from section 1).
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

If step 4 applied migrations, do not start the old version against the migrated database. Rolling
back then needs a live recovery. Section 7 of [Backup and Restore](BACKUP_AND_RESTORE.md) does not
perform or authorize one: that runbook verifies a backup on an isolated target only. At the rollback
decision:

1. Stop the new runtime, the agent CLIs and every other writer, and keep them stopped.
2. Keep the matched backup from step 2 and the old checkout directory unchanged.
3. Restore the backup's database dump and `CODORQ_DIR` copy only through a separately approved live
   recovery: the operator explicitly authorizes it, confirms the target server, database and data
   directory, and takes a safety backup of the current state first.
4. Validate the restored pair before starting old code. The latest `schema_migrations` entry and the
   table counts must match the backup's `BACKUP.json`, and the restored `CODORQ_DIR` files must match
   its `companion.sha256`, using the same checks as the isolated verification in Backup and Restore
   section 6.
5. Only then start the old directory against the restored data.

Keep the old directory and the backup until the new installation is verified.

## 10. Copyable setup prompts

### Machine preparation

```text
Prepare this Codorq checkout for a local multi-agent run. Read docs/user/QUICK_START.md first; in a source checkout also read docs/user/GETTING_STARTED.md. Use Node.js 22.x from .nvmrc, install dependencies, verify PostgreSQL 16+, tmux, and the agent CLI I name, then run npm run build:all and the local PostgreSQL initialization flow. Use only the MCP endpoint and relative project paths from this checkout. Run Preflight and report every failure without inventing a pass. Do not store secrets in Codorq memory, tasks, channels, or diagnostics.
```

### Four-session walkthrough

```text
Follow docs/user/QUICK_START.md and templates/skills/codorq to set up the four-session walkthrough in a disposable Git repository with a committed README.md. In a source checkout, also consult docs/user/GETTING_STARTED.md.

Use four distinct sessions in one workspace, one each for lead, dev, reviewer and qa. Each session must check in under its own identity. Confirm that all four roles are registered in the workspace and have the lead claim it. If a role is missing, stop and tell me which session to connect.

Propose the README title change from step 5 and wait for my approval. Follow the documented handoffs and record evidence at each step. Have the reviewer and QA check the same commit. Tell me the reviewed commit ID, the QA verdict and the task status. Explain where I can check them in the Cockpit. If a check fails, report it. Stop at tested. Do not push, publish or change release visibility.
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

For expanded topology, recovery, and source-checkout-only detail, continue with `docs/user/GETTING_STARTED.md`, `docs/user/CONFIGURATION.md`, and `docs/user/TOOLS_REFERENCE.md`.


### Scoped operator holds

Use Cockpit **Operator holds** for runtime/Group scope, Workspace Control for one workspace, or Admin Overview for any scope. Review the target and family selection before confirming. Draining prevents new work while existing claims reach a safe handoff; paused means no covered work remains in flight. Source scope, families, reason and in-flight count remain visible. Resume ends only the selected hold; inherited holds and other workspace/family/agent/release controls remain in force. See [Operator holds](USER_MANUAL.md#operator-holds).
