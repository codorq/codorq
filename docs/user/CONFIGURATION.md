# Codorq Configuration Reference

## Agent launch TLS settings

Set `CODORQ_PG_SSL` explicitly in the environment that starts the supported Codorq
launcher/runtime service, or in the operator's launch profile before generating a
manual launch plan. A variable exported only by `~/.zshrc` is not available to
an intentionally rc-free shell such as `zsh -f`. Codorq does not source shell
rc files or discover additional environment/config files to fill this gap.

Managed fresh, manual and planned-restart commands carry only this nonsecret TLS
flag into Codex (with `--no-daemon`), Claude, Antigravity and native/linear
OpenCode processes, so their normal hook/CLI children inherit it. Codex also
receives an explicit tool-shell policy entry for that flag. The command builder
reads the launcher environment when the command is generated; an explicitly
supplied environment takes precedence. Managed Codex exec uses its existing
request-over-parent environment precedence for both the child process and this
policy entry. Unknown client families keep their existing behavior.

The flag uses the runtime's existing boolean semantics. Explicit `true` stays
true; explicit `false` is for a trusted self-managed server without TLS.
An omitted flag adds no override, so existing inheritance and the runtime's TLS-on
default are unchanged. Invalid explicit values retain the secure true fallback.
URLs, passwords, certificate options and unrelated environment variables are
not copied into generated commands, plans or agent metadata by this change.
Existing provider credential inheritance/scrubbing remains unchanged.

Changing a tmux session environment cannot update a running agent's process
environment. Recover an existing client only through an authorized relaunch of
its same recorded conversation, then perform the normal pane-bound check-in or
proof/adopt flow. Do not register a replacement identity or assume that changed
tmux settings repaired an already running notify child. A source change or a
generated launch command is not deployment or proof of restored sampling.

Summary workflow MCP authority is a runtime contract: start, approval and release require the verified current workspace lead, without a configuration bypass. Workflow-only updates preserve protected task metadata and prior-lead overrides; actual protected writes retain their authorization checks. See [summary workflow tools](TOOLS_REFERENCE.md#summary_workflow_start).

<!-- unexpected-agent-loss -->
The observer shares the normal dispatch pass's roster, bindings and availability snapshot. It does not write empty state to healthy agents or repeatedly load resolved historical actors; a genuinely later expiry remains eligible for recurrence. Retention read errors appear in fleet diagnostics instead of disabling lead reports. Only active agent-instance rows follow the current terminal dispatchability contract; an idle turn is not a separate identity status or a process-death signal.

Unexpected agent-loss monitoring uses the existing scheduler tick and lead attention path; it adds no daemon or installed skill configuration. Existing workspace/operator holds, agent/family pauses, disabled families, provider capacity and quota restrictions retain their effects. Runtime-owned agent metadata unexpectedAgentLoss persists incidents; operator custom metadata is preserved by metadata-only CAS, which does not renew liveness. Unchanged incidents request at most two ten-minute reminders after their initial notice; material refusal-code/lead-owner changes get one notice per distinct key, capped at 32 keys per incident. Budget exhaustion leaves unresolved capacity visible for explicit lead/operator disposition. schedulerDisabled prevents scheduled monitoring together with the existing scheduler. Installation/restart and actual validation remain separate delivery steps.

Delivery-flow observability reuses the workspace execution evidence window (`inProgressEvidenceWindowMs` / existing seconds alias, default 90 seconds); it adds no timer or execution-mode setting. The runtime records protected `deliveryProgress.at` only when accepted candidate, owner, serial lane or validated delivery-step facts advance. Notes and heartbeats do not reset this age. Missing/unavailable owners and stale delivery progress feed the existing lead cause fingerprint/backoff, with a stable progress generation so time alone does not create repeated causes. Actual semantic progress re-arms the cause. Every actual entry into ready rechecks scope intent, including blocked recovery; this adds no new initial task status or retroactive ready-claim gate. Release intent is an assertion, not configuration authority; holds, selective release policy, claims, SoD and push/deploy permissions remain separate. Shipped lead-template changes use existing skill-sync and drift reporting; do not assume installed files or running-session guidance changed.

## Workspace path ownership and existing identities

A workspace's `paths` are enrollment claims, including auxiliary repositories that differ from
its `primaryPath`. Claude SessionStart resolves the hook project path before a payload workspace
hint or cached identity. The most specific matching path wins; equal paths prefer their primary
owner, and an unresolved equal-rank tie refuses enrollment. A tmux session name does not select a
workspace. If a repository resolves to an unexpected workspace, inspect the registered path claims
before changing titles or inherited environment hints.

Changing a path mapping does not transfer an existing agent, its tasks, roles or live session to
another workspace. A literal operator callsign can also remain explicit. Review the intended path
configuration through the operator workflow and handle an existing foreign identity through its
supported lifecycle; do not rename or rebind it to make the title look correct. Current resolver
output explains the present selection, while the original registration requires its own provenance.

## Common setup choices

Task hierarchy is a task-model contract, not a switch: summary workflow/roster configuration
controls coordination and the child execution gate; it does not make a summary a worker task.
See [Summary containers and executable children](../agents/MULTI_AGENT_PLAN_EXECUTION.md#summary-containers-and-executable-children).

Most workspaces can keep the defaults and set only their Postgres connection. The detailed reference stays below; use these sections for less common options and full behavior:

- **Runtime state and namespace:** `CODORQ_DIR` defaults to `~/.codorq`, and `CODORQ_NAMESPACE` defaults to `work`. Change these only when the data directory or default namespace needs to differ. See [Core Settings](#core-settings).
- **Database:** `CODORQ_DB_ENGINE` defaults to Postgres; SQLite is accepted only for automated tests. Prefer `CODORQ_PG_URL`; when it is set, it takes precedence over `CODORQ_PG_HOST`, `CODORQ_PG_PORT`, `CODORQ_PG_USER`, `CODORQ_PG_PASSWORD`, and `CODORQ_PG_DATABASE`. Without a URL, the defaults are host `127.0.0.1`, port `5432`, and database `codorq`; user and password have no defaults. `CODORQ_PG_SSL` and `CODORQ_PG_SSL_REJECT_UNAUTHORIZED` both default to `true`. Set `CODORQ_PG_SSL=false` only for a trusted self-managed local server without TLS. See [Database Engine Settings](#database-engine-settings) and [Runtime DB Guidance](#runtime-db-guidance).
- **Everyday memory defaults:** `CODORQ_PROFILE=default` gives `CODORQ_POLICY=strict`, `CODORQ_SENSITIVITY=private`, `CODORQ_RETENTION_POLICY=ttl`, `CODORQ_TTL_DAYS=90`, and `CODORQ_REDACT=true`. `CODORQ_PROFILE=clawd` changes the policy, sensitivity, and retention defaults only when their individual settings are unset. `CODORQ_REDACT=false` does not disable the unconditional redaction of operator and lead conversation history. See [Search and Memory Policy](#search-and-memory-policy).

Codorq reads environment variables from the process that starts it; it does not load `.env` files automatically. Never commit database credentials or copy them into configuration examples.
## Environment variable tiers (1.0)

Codorq 1.0 documents a common set of environment variables: the ones an installation needs for its data directory, PostgreSQL, the setup and Cockpit entry points, agent identity and memory defaults. Every other variable the runtime reads still works exactly as before, but it is either **advanced** (tuning, diagnostics, or values Codorq sets itself for the agents it launches) or **experimental** (may change or disappear in a minor release). No variable was removed or renamed for 1.0; aliases and precedence are unchanged.

`node scripts/env-inventory.mjs` lists every variable the runtime reads, with the file and line of each read, from `src/` and the scripts the release archive ships. `tests/env-inventory.test.ts` fails when that inventory and this section disagree, or when the common set grows past 25. A few internal development switches are deliberately left out of this recipient-facing page; the test keeps them in an explicit list and checks that each one is still read in source.

### Common

| Variable | Default | Purpose |
|----------|---------|---------|
| `CODORQ_DIR` | `~/.codorq` | Data directory for runtime state, logs and caches. |
| `CODORQ_NAMESPACE` | `work` | Default namespace for reads and writes. |
| `CODORQ_TMUX_BIN` | auto-detected | Absolute path to `tmux` when the runtime runs under a minimal `PATH`. |
| `CODORQ_DB_ENGINE` | `postgres` (`sqlite` when `NODE_ENV=test`) | Database engine. SQLite is accepted only for automated tests. |
| `CODORQ_PG_URL` | unset | PostgreSQL connection URL. Takes precedence over the separate connection settings. |
| `CODORQ_PG_HOST` | `127.0.0.1` | PostgreSQL host when no URL is set. |
| `CODORQ_PG_PORT` | `5432` | PostgreSQL port when no URL is set. |
| `CODORQ_PG_USER` | unset | PostgreSQL user when no URL is set. |
| `CODORQ_PG_PASSWORD` | unset | PostgreSQL password when no URL is set. Never commit it. |
| `CODORQ_PG_DATABASE` | `codorq` | PostgreSQL database when no URL is set. |
| `CODORQ_PG_SSL` | `true` | Use TLS for PostgreSQL. Set `false` only for a trusted local server without TLS. |
| `CODORQ_PG_SSL_REJECT_UNAUTHORIZED` | `true` | Reject PostgreSQL certificates that do not verify. |
| `CODORQ_SETUP_PORT` | ephemeral | Loopback port of the setup wizard. |
| `CODORQ_OPERATOR_TOKEN_HASH` | unset | SHA-256 digest of the operator token that unlocks operator control in the Cockpit. |
| `CODORQ_NOTIFY_BACKENDS` | see [Operator Notifications](#operator-notifications) | Comma-separated notification backends, or `off`. |
| `CODORQ_WORKSPACE_ID` | resolved from the project path | Workspace an agent session binds to. |
| `CODORQ_AGENT_ID` | set at launch | Agent identity of a launched agent session. |
| `CODORQ_AGENT_FAMILY` | inferred | Agent family (`claude`, `codex`, `antigravity`, `opencode`) when it cannot be inferred. |
| `CODORQ_PROFILE` | `default` | Memory preset for the search and retention defaults. |
| `CODORQ_POLICY` | `strict` | Memory search policy: `strict`, `default` or `wide`. |
| `CODORQ_SENSITIVITY` | `private` | Highest sensitivity that memory search returns. |
| `CODORQ_RETENTION_POLICY` | `ttl` | Memory retention: `ttl` or `forever`. |
| `CODORQ_TTL_DAYS` | `90` | Retention period in days for the `ttl` policy. |
| `CODORQ_REDACT` | `true` | Redact secrets from stored content. Operator and lead conversation history is always redacted. |

### Advanced

- **Scheduler and wake timing:** `CODORQ_CAPABILITY_DOWNWARD_FENCE_DELTA`, `CODORQ_SCHEDULER_ASSIGNED_NOT_CLAIMED_TIMEOUT_MS`, `CODORQ_SCHEDULER_AUTO_CONTINUE_DISABLED`, `CODORQ_SCHEDULER_DISABLED`, `CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS`, `CODORQ_SCHEDULER_LEAD_ACTIVITY_WINDOW_MS`, `CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS`, `CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER`, `CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS`, `CODORQ_SCHEDULER_LEAD_WAKE_DEBOUNCE_MS`, `CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS`, `CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS`, `CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_DISABLED`, `CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_MARGIN_MS`, `CODORQ_SCHEDULER_READY_LOW_WATERMARK`, `CODORQ_SCHEDULER_RUNWAY_MIN_READY_PER_LANE`, `CODORQ_SCHEDULER_WAKE_ACK_MAX_RETRIES`, `CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS`, `CODORQ_SCHEDULER_WAKE_INPUT_RECHECK_DELAY_MS`, `CODORQ_SCHEDULER_WAKE_RETRY_CAP_QUIET_MS`, `CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS`, `CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS`
- **Channels and inbox hooks:** `CODORQ_CHANNEL_HEARTBEAT_INTERVAL_MS`, `CODORQ_CHANNEL_HISTORY_DIR`, `CODORQ_CHANNEL_INBOX_BACKLOG_PRINT_LIMIT`, `CODORQ_CHANNEL_INBOX_DIR`, `CODORQ_CHANNEL_INBOX_ENABLED`, `CODORQ_CHANNEL_INBOX_MODE`, `CODORQ_CHANNEL_INBOX_POLL_INTERVAL_MS`, `CODORQ_CHANNEL_INBOX_PRINT_MAX`, `CODORQ_CHANNEL_INBOX_SILENT`, `CODORQ_CHANNEL_INBOX_TOPICS`, `CODORQ_CHANNEL_SENDER`, `CODORQ_CHANNEL_SOCKET`, `CODORQ_CHANNEL_STATE_DIR`, `CODORQ_CHANNEL_TOPIC`
- **Notifications:** `CODORQ_NOTIFY_HUMAN_ACTION_DELAY_MS`, `CODORQ_NOTIFY_MIN_SEVERITY`, `CODORQ_NOTIFY_RECEIPT_DIR`, `CODORQ_NOTIFY_SLACK_CHANNEL`, `CODORQ_NOTIFY_SLACK_DRY_RUN`, `CODORQ_NOTIFY_SLACK_ENABLED`, `CODORQ_NOTIFY_SLACK_WEBHOOK_URL`, `CODORQ_NOTIFY_THROTTLE_MS`
- **Artifact cleanup:** `CODORQ_CLEANUP_CHANNEL_EVENTS_DAYS`, `CODORQ_CLEANUP_DIAGNOSTIC_BUNDLES_DAYS`, `CODORQ_CLEANUP_MAX_SIZE_CHANNEL_EVENTS_BYTES`, `CODORQ_CLEANUP_MAX_SIZE_CHATS_BYTES`, `CODORQ_CLEANUP_MAX_SIZE_DIAGNOSTICS_BYTES`, `CODORQ_CLEANUP_MAX_SIZE_LOGS_BYTES`, `CODORQ_CLEANUP_MAX_SIZE_PAYLOAD_CACHE_BYTES`, `CODORQ_CLEANUP_MAX_SIZE_TOOL_OUTPUTS_BYTES`, `CODORQ_CLEANUP_PAYLOAD_CACHE_DAYS`, `CODORQ_CLEANUP_TMP_CHATS_DAYS`, `CODORQ_CLEANUP_TMP_TOOL_OUTPUTS_DAYS`
- **PostgreSQL tuning:** `CODORQ_PG_FTS_CONFIG`, `CODORQ_PG_SCHEMA`
- **Logging, events and snapshots:** `CODORQ_EVENTS_DIR`, `CODORQ_EVENTS_ENABLED`, `CODORQ_LOGGING_CONSOLE`, `CODORQ_LOGGING_CONSOLE_LEVEL`, `CODORQ_LOGGING_DIR`, `CODORQ_LOGGING_ENABLED`, `CODORQ_LOGGING_LEVEL`, `CODORQ_SNAPSHOTS_DIR`
- **Isolated wake canary evidence:** `CODORQ_WAKE_CANARY_RUN_ID`
- **File watcher:** `CODORQ_WATCH_DEBOUNCE_MS`, `CODORQ_WATCH_ENABLED`, `CODORQ_WATCH_POLL_MS`
- **OpenCode adapter:** `CODORQ_OPENCODE_BIN`, `CODORQ_OPENCODE_ENABLE_PRESENCE_CLAIM`, `CODORQ_OPENCODE_KILL_GRACE_MS`, `CODORQ_OPENCODE_PRESENCE_SCRIPT`, `CODORQ_OPENCODE_RUNTIME_ENTRY`, `CODORQ_OPENCODE_STATE_DIR`, `CODORQ_OPENCODE_STATUS_TIMEOUT_MS`, `CODORQ_OPENCODE_STATUS_URL`, `CODORQ_OPENCODE_TURN_TIMEOUT_MS`
- **Agent identity and launch (set by Codorq for the agents it launches):** `CODORQ_*_AGENT_MODEL`, `CODORQ_AGENT_DISPLAY_NAME`, `CODORQ_AGENT_EFFORT`, `CODORQ_AGENT_EFFORT_LEVEL`, `CODORQ_AGENT_HEARTBEAT_TTL_MS`, `CODORQ_AGENT_LABEL`, `CODORQ_AGENT_MODEL`, `CODORQ_AGENT_REGISTER_METADATA`, `CODORQ_AGENT_ROLE`, `CODORQ_AGENT_ROLES`, `CODORQ_AGENT_TAB_TITLE_DEBUG`, `CODORQ_AGENT_TAB_TITLE_DIST`, `CODORQ_AGENT_TAB_TITLE_PS`, `CODORQ_AGENT_TAB_TITLE_TMUX`, `CODORQ_AGENT_TAB_TITLE_TTY`, `CODORQ_AGENT_TAB_TITLE_WEZTERM`, `CODORQ_AGENT_WARM_START_FROM`, `CODORQ_AGENT_WATCH_PID`, `CODORQ_CODEX_AGENT_MODEL`, `CODORQ_CONTROLLER_OWNED`, `CODORQ_HOST_ID`, `CODORQ_PROJECT_PATH`, `CODORQ_SESSION_END_DEADLINE_EPOCH_MS`, `CODORQ_SESSION_ID`, `CODORQ_SESSION_PRESENCE_PS`, `CODORQ_SESSION_PRESENCE_TMUX`, `CODORQ_SESSION_START_REGISTRATION_ERROR`, `CODORQ_TASK_LIST_ID`, `CODORQ_TMUX_PANE_INDEX`, `CODORQ_TMUX_SESSION_NAME`, `CODORQ_TMUX_WINDOW_INDEX`, `CODORQ_WORKSPACE_DISPLAY_NAME`, `CODORQ_WSL_DISTRO`
- **Hooks and capture:** `CODORQ_AUTO_SYNC_CLAUDE_MEMORY`, `CODORQ_CAPTURE_LOG_DIR`, `CODORQ_HOOK_REGISTER_TIMEOUT_MS`, `CODORQ_HOOK_STATE_DIR`, `CODORQ_PRECOMPACT_DEBOUNCE_MS`, `CODORQ_PRECOMPACT_TIMEOUT_MS`, `CODORQ_PRESENCE_SPAWN_TIMEOUT_MS`, `CODORQ_PRESENCE_STDIN_TIMEOUT_MS`, `CODORQ_SKIP_SESSION_END_CAPTURE`
- **Release, test and build tooling:** `CODORQ_NODE_MODULE_VERSION_OVERRIDE`, `CODORQ_NODE_VERSION_OVERRIDE`, `CODORQ_PRIVATE_IDENTIFIERS_FILE`, `CODORQ_RELEASE_BASELINE_ARCHIVE`, `CODORQ_TEST_CAMPAIGN_DIR`, `CODORQ_TEST_CAMPAIGN_RESERVE_MB`, `CODORQ_TEST_CAMPAIGN_SLOTS`
- **Other runtime settings:** `CODORQ_CURATED_MEMORY_BUDGET_CHARS`, `CODORQ_DATA_DIR`, `CODORQ_HUMAN_NAME`, `CODORQ_JIRA_IN_PROGRESS_SYNC_ENABLED`, `CODORQ_MAINTENANCE`, `CODORQ_MCP_PAYLOAD_TTL_SECONDS`, `CODORQ_MCP_RESPONSE_BUDGET`, `CODORQ_OPERATOR_TOKEN`, `CODORQ_OPERATOR_URL`, `CODORQ_PANE_PROMPT_MAX_BYTES`, `CODORQ_QUOTA_EXHAUSTED_FAMILIES`, `CODORQ_RUNTIME_ROOT`, `CODORQ_WEB_BASE_URL`, `CODORQ_WORKTREE_POLICY`
- **Unprefixed variables (platform, agent clients and legacy hook inputs):** `ASSISTANT_AGENT_FAMILY`, `ASSISTANT_AGENT_MODEL`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `CODEX_THREAD_ID`, `DEBUG_NOTIFY`, `HOME`, `HOSTNAME`, `HUMAN_NAME`, `MEMORY_END_AGENT`, `MEMORY_END_TAGS`, `MEMORY_FLUSH_AGENT`, `MEMORY_FLUSH_NOTE`, `MEMORY_FLUSH_TAGS`, `MEMORY_START_AGENT`, `MEMORY_START_MAX_CHARS`, `MEMORY_START_SCOPE`, `MEMORY_START_SUMMARY`, `MEMORY_START_TAGS`, `NODE_ENV`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_SERVER_USERNAME`, `PWD`, `SOURCE_DATE_EPOCH`, `TMUX`, `TMUX_PANE`, `TMUX_PANE_INDEX`, `TMUX_SESSION_NAME`, `TMUX_WINDOW_INDEX`, `USER`, `WEZTERM_CONFIG_FILE`, `WEZTERM_PANE`, `WSL_DISTRO_NAME`, `XDG_CONFIG_HOME`

### Experimental

- **Semantic search:** `CODORQ_SEMANTIC_API_KEY`, `CODORQ_SEMANTIC_COMMAND_TIMEOUT_MS`, `CODORQ_SEMANTIC_DIMS`, `CODORQ_SEMANTIC_EMBED_CMD`, `CODORQ_SEMANTIC_ENABLED`, `CODORQ_SEMANTIC_ENDPOINT`, `CODORQ_SEMANTIC_FTS_WEIGHT`, `CODORQ_SEMANTIC_HTTP_TIMEOUT_MS`, `CODORQ_SEMANTIC_MAX_CANDIDATES`, `CODORQ_SEMANTIC_MIN_SCORE`, `CODORQ_SEMANTIC_MODEL`, `CODORQ_SEMANTIC_PROVIDER`, `CODORQ_SEMANTIC_SCORE_WEIGHT`, `CODORQ_SEMANTIC_URL`, `CODORQ_SEMANTIC_VECTOR_WEIGHT`
- **Memory distillation:** `CODORQ_DISTILL_AGENT`, `CODORQ_DISTILL_AGENT_FAMILIES`, `CODORQ_DISTILL_COMMAND`, `CODORQ_DISTILL_ENABLED`, `CODORQ_DISTILL_MAX_SESSIONS`, `CODORQ_DISTILL_REQUIRE_REVIEW`, `CODORQ_DISTILL_RUN_ID`, `CODORQ_DISTILL_SCHEDULE`, `CODORQ_DISTILL_SCOPE`, `CODORQ_DISTILL_TIMEZONE`, `CODORQ_DISTILL_WORKSPACE`, `CODORQ_DREAMING_AGENT`, `CODORQ_DREAMING_AGENT_FAMILIES`, `CODORQ_DREAMING_COMMAND`, `CODORQ_DREAMING_ENABLED`, `CODORQ_DREAMING_MAX_SESSIONS`, `CODORQ_DREAMING_REQUIRE_REVIEW`, `CODORQ_DREAMING_SCHEDULE`, `CODORQ_DREAMING_SCOPE`, `CODORQ_DREAMING_TIMEZONE`

`CODORQ_*_AGENT_MODEL` stands for the per-family model variable, for example `CODORQ_CODEX_AGENT_MODEL`. `CODORQ_OPERATOR_TOKEN` is never read; Codorq removes it, with `CODORQ_OPERATOR_TOKEN_HASH`, from the environment of the agents it launches.

The live wake canary runner sets its run identifier automatically inside the isolated runtime. Leave it unset for normal operation.

## Manual capture-to-reuse memory loop

The opt-in `memory_loop` protocol separates capture, independent review, strict apply/index, scoped lexical/vector/hybrid retrieval and explicit task use; see [the action contract and unexecuted product-corpus recipe](../memory/MEMORY_LOOP.md) for role, configuration, failure and real-provider acceptance gates.


A genuine current-round QA PASS can move Git work to `tested` even when the historical implementer is paused or its family is disabled in the workspace. Completion preserves source, reviewer and QA attribution. An explicit eligible delivery assignee or assignment clear takes precedence; otherwise an eligible live integration owner or implementer receives delivery work. If neither is eligible, delivery remains unassigned for lead routing. Disabled families still receive no new claims or automated wakes.

Heartbeat TTL remains a freshness threshold. After a pause, dispatch may use current verified session/process/pane ownership for a quiet bound identity without changing that clock. Dead, replaced, missing or conflicting ownership remains refused; no TTL/config change or model prompt is needed to prove availability.

Independent review and QA remain the automatic default. A verified operator or the active workspace lead may deliberately authorize one named agent for the current queued stage and exact candidate, using `metadata.routing.sodException`. Routine assignment does not authorize a conflict. Agents execute a valid recorded exception without re-deciding that authorization; claims still enforce identity, role, capability, holds, state and evidence. The runtime labels the result as using an exception, not independent verification. See [the tool contract](TOOLS_REFERENCE.md#explicit-task-stage-sod-exception).

Workspace evidence metrics distinguish an active status claim from observed execution. The UI shares the runtime freshness classifier and workspace evidence window (90 seconds by default); review and QA use the claim's current-stage transition, so an earlier-stage ping does not prove current work. No execution record is unobserved. Progress counts non-cancelled, non-summary executable leaves; `done` is recorded completion, `tested` awaits integration, and delivery-proven counts require a complete accepted-candidate-bound recorded receipt. Every snapshot shows its observation time. Historical statuses are never rewritten by metrics. Seven-day cycle and first-pass samples use status-transition event time and current scope membership, excluding missing lifecycle origins; context pressure is not consumption and token consumption, cost and utilization remain unavailable.

Repeated sweeps route each blocking finding generation once. An eligible implementer keeps an active correction claim; an exact-commit correction handoff stays available for independent review. New or reopened blockers and candidate changes require fresh correction routing. Open blocking findings still prevent QA advancement and completion, and reviewer/QA separation of duties and workspace holds still apply.

Replacement identities inherit review/QA conflicts from explicit runtime recovery records, including multiple hops. Pane reuse, duplicate cleanup, labels and legacy JSON hints do not establish lineage. An authorized explicit rotate with a verified successor records continuity; ambiguous legacy records require operator verification before recording recovery. Finding verification remains independent during correction; implementers may append correction evidence without resolving findings. Result authors must be active; transport-dead authors first recover their transport. Keep original source actors in evidence. Missing, cross-workspace or cyclic lineage fails closed; rotation never grants lead authority.

Codorq is typically deployed as one shared local runtime.
Recommended default topology:
- shared MCP HTTP server
- shared web UI
- shared local channel server


Automated worker wakes require currently executable owned or claimable work. The runtime rechecks the semantic task queue before terminal delivery; role broadcasts require owned work, and a completed handoff wakes its actor only for another executable task. Empty or human-waiting queues remain silent, with `no_executable_worker_work` recorded for a refused delivery. Heartbeats maintain liveness without starting a turn. Direct agent/operator instructions, lead coordination, and checkpoint recovery use separate delivery paths. An explicitly addressed direct-channel follow-up to an agent that owns an active task (`in_progress`, `review_in_progress`, `qa_in_progress`) can wake that same live idle owner without changing its claim, or wait while its pane is busy and be delivered once when it is idle; the wait is cancelled when the agent's session or binding changes, the task ends or moves to another owner, or the agent checks in. The wake never acknowledges the message: it stays in the check-in inbox until the recipient acknowledges the page it read. Watchdog recovery requires a currently owned active task that is not waiting for a human decision.

Lead attention posted while the lead is working remains pending for terminal delivery. Routine lead wakes use one durable slot per exact runtime session across MCP requests, channel attention, scheduler retries and restarts. Busy ticks coalesce the latest state instead of queuing prompts; unread tasks and completion milestones remain durable. A verified `workspace_my_work` check-in acknowledges a submitted routine wake. A submitted wake still unacknowledged after `CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS` (20 minutes by default) is redelivered once as a fresh wake, through every busy, input, native-decision and hold guard. If that redelivery also expires, the runtime raises one high-severity operator notification naming the lead, its pane and how long the wake has been unacknowledged, and does not repeat it on later cycles. Only a verified check-in resets this, so a tmux-only turn never counts. Newer genuine bound work in the same current lead session can instead mark an older pending or reserved slot `superseded`, rotating its delivery token while retaining the latest attention and normal cooldown. Supersession does not acknowledge unread message bodies; read the addressed channels at a safe boundary. Session heartbeats, scheduler keepalive, inbox hints, timeouts and arbitrary actor IDs cannot supersede a slot. Newer delivery generations and busy panes, partial input, operator drafts and native decisions remain protected. Work evidence can supersede an older slot; only the verified check-in acknowledges it. Routine delivery keeps the configured cooldown, normally at least 120 seconds. Unacknowledged lead completions and addressed notices remain eligible for a reminder after cooldown even when the work queue is unchanged. Explicit operator directives and context recovery retain their existing authority and safeguards. Recent bound non-lifecycle MCP calls and actual pane/turn activity defer injection; operator input and workspace pause still prevent delivery. The idle report exposes a bounded diagnostic of the exact current lead-session cadence slot; scope, session or read uncertainty is shown as unknown, and the snapshot is not evidence of terminal delivery, acknowledgement or crash-safe capture.

During long work, inspect `task_activity_ping.channelAttention.readRequired` at the next safe boundary and before another long tool group. Read and drain `workspace_my_work.inbox` and use `channel_read` for full instructions; `channelAttention` is only a sample. Checkpoint source preparation before following a genuinely higher-priority authorized instruction. Running admitted tests or process groups must honor their stop/completion/closure contract before switching. Priority grants no execution permission, identity replacement, busy-pane input, modal bypass or draft overwrite. The hint is bounded, read-only and may repeat: it neither marks messages read nor advances cursors or consumes wake slots. The ordinary heartbeat retains its existing activity semantics.

Before routine terminal delivery, pending-slot persistence precedes renewed recipient, claim, hold, process and composer checks. A proven refusal before any paste or key attempt returns only its own token to attention; an uncertain terminal write stays pending unless a verified recipient check-in acknowledges it or newer genuine current-session work supersedes its generation. After the final awaited hold read, routine delivery evaluates the caller claim together with the current pending token and state before synchronous native process/composer inspection and write. Protected approval delivery retains its caller-claim-before-hold ordering.

## Runtime DB Guidance

Identity recovery uses live tmux evidence as well as durable database state. There is no setting that weakens the guard: a missing runtime-session row is recreated only for the exact session recorded on an expired agent in its exact stable live pane, and the caller process must run inside that pane. Moving an existing session still requires the old pane to be absent and the destination unoccupied. Changing sessions requires an operator-approved takeover. `identity_continuity_unrecoverable` is the sole response that authorizes exactly one replacement registration; the replacement then receives the old durable task assignment with its existing authorized roles; lead continuity requires separate explicit operator authorization. A failed tmux inspection is not proof of absence: `previous_pane_unverifiable` never permits a replacement; restore reliable inspection before minting a fresh proof.

Codorq runtime is Postgres-first.

Git candidate identity protection is a task-write contract, not a configurable bypass: partial evidence reports preserve omitted commit/branch fields, and review approval requires a full object ID and valid branch. Incomplete Git QA approval snapshots require a fresh implementation/review cycle. Explicit lead-set non-Git completion retains its durable-result workflow. Choose the final destination, target ref and ordered delivery steps before execution. These are task policy fields, not environment settings. See the [delivery completion contract](TOOLS_REFERENCE.md#delivery-completion-contract) and [Task completion and delivery](TASK_COMPLETION_AND_DELIVERY.md).

There is no recovery-bypass setting for `transport_dead`. A single-use proof minted by a process inside the exact recorded stable pane can restore that binding only for the same recorded session. Replaced bindings and dead-binding pane moves remain refused. See [identity adoption](TOOLS_REFERENCE.md#identity_adopt).

Default engine selection:
- `NODE_ENV=test` with no explicit engine override: `sqlite`
- all other runtime modes with no explicit engine override: `postgres`

SQLite is retained only for isolated automated tests and as a read-only historical source for the SQLite-to-Postgres import tool. It cannot be used to start a Codorq runtime. See [Database Engine Settings](#database-engine-settings).

Before cleaning runtime artifacts or moving a Codorq install to another machine, follow the [Backup and Restore Runbook](BACKUP_AND_RESTORE.md). It covers Postgres dumps, `${CODORQ_DIR}` memory/event files, restore validation, and the historical SQLite import path.

## Database Engine Settings

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_DB_ENGINE` | `postgres` (or `sqlite` when `NODE_ENV=test`) | Runtime DB engine. Production and operator runs require `postgres`; `sqlite` is accepted only under `NODE_ENV=test`. |
| `CODORQ_PG_URL` | — | Full Postgres connection string (preferred) |
| `CODORQ_PG_HOST` | `127.0.0.1` | Postgres host (used when `CODORQ_PG_URL` is not set) |
| `CODORQ_PG_PORT` | `5432` | Postgres port |
| `CODORQ_PG_USER` | — | Postgres user |
| `CODORQ_PG_PASSWORD` | — | Postgres password |
| `CODORQ_PG_DATABASE` | `codorq` | Postgres database name |
| `CODORQ_PG_SCHEMA` | — | Optional Postgres schema |
| `CODORQ_PG_SSL` | `true` | Enable TLS for Postgres connections. Keep `true` for managed or hosted Postgres; set `false` only for a trusted self-managed local server without TLS, which fails startup with "The server does not support SSL connections" otherwise. |
| `CODORQ_PG_SSL_REJECT_UNAUTHORIZED` | `true` | Enforce server certificate validation when TLS is enabled |
| `CODORQ_PG_FTS_CONFIG` | `simple` | Postgres text search config used by `memory_docs.content_search_vector` (for example `english`, `simple`) |

### Connection and TLS settings for CLI commands

Each Codorq command reads its PostgreSQL connection from its own process environment. This applies to `up`, `db-migrate` and workspace CLI commands such as `workspace-upsert` and `workspace-list`. Codorq does not load `.env` files or shell rc files, and a running runtime does not pass its settings to commands started in another shell. Export the same `CODORQ_PG_*` values in every shell that runs a Codorq command, or `source` your own file first. A shell without them connects to `127.0.0.1:5432`, database `codorq`, with verified TLS.

TLS settings come from one of two places:

1. **TLS parameters in `CODORQ_PG_URL`.** When the URL has an `sslmode` or `sslrootcert` parameter, the URL decides, and `CODORQ_PG_SSL` and `CODORQ_PG_SSL_REJECT_UNAUTHORIZED` are ignored.
   - `sslmode=disable` turns TLS off.
   - `sslmode=verify-full` verifies the certificate and the host name. The bundled driver treats `require`, `prefer` and `verify-ca` the same way.
   - `sslrootcert=<path>` names the CA certificate to trust.
   - `sslmode=no-verify` encrypts without verifying the certificate.
2. **`CODORQ_PG_SSL` and `CODORQ_PG_SSL_REJECT_UNAUTHORIZED`**, both `true` by default, when the URL has no TLS parameter.

The libpq variables `PGSSLMODE`, `PGSSLROOTCERT` and `PGHOST` do not configure the runtime or the workspace CLI commands. `PGUSER` and `PGPASSWORD` still apply when neither `CODORQ_PG_USER`/`CODORQ_PG_PASSWORD` nor `CODORQ_PG_URL` supplies a user name or password.

`npm run postgres:init` is the exception. Both of its steps connect with `CODORQ_PG_URL`, or `postgres://localhost:5432/codorq` when it is unset, so `CODORQ_PG_HOST`, `CODORQ_PG_PORT`, `CODORQ_PG_USER`, `CODORQ_PG_PASSWORD` and `CODORQ_PG_DATABASE` do not apply to it. Its first check connects to the maintenance database, follows the URL's TLS parameters or `PGSSLMODE`, ignores `CODORQ_PG_SSL`, and connects without TLS when neither is set. Its migration step applies `CODORQ_PG_SSL` and `CODORQ_PG_SSL_REJECT_UNAUTHORIZED` unless the URL has TLS parameters.

**Self-signed certificate errors.** A workspace CLI command can fail with an error that mentions a self-signed certificate even though `up` works. This happens when the command uses verified TLS against a server whose certificate Node.js does not trust. The usual cause is a shell that lacks the `CODORQ_PG_SSL` value used for `up`. Fix it in this order:

1. Export the same settings you used for `up`.
2. If the server's certificate comes from a private CA, add `sslmode=verify-full&sslrootcert=/path/to/ca.pem` to `CODORQ_PG_URL` and connect by the host name in the certificate.
3. Use `CODORQ_PG_SSL=false` only for a trusted local server that accepts connections without TLS.

Keep `CODORQ_PG_SSL_REJECT_UNAUTHORIZED=true`. With `false`, the connection is encrypted but accepts any certificate.

Every ordinary command that opens the PostgreSQL database (including `mcp`, `mcp-http`, `up` and the identity-only `identity-proof-mint`) first takes a shared admission lock on one extra connection and keeps it until it closes the database. `codex-bootstrap` opens the database, and so takes the lock, only after its local pane and process-ancestry checks pass; their structured refusals need no database. `conversation-capture --stats-only` reads only the transcript and never opens the database or takes the lock. Commands in one process share that connection. Installation maintenance takes the same lock exclusively, so while maintenance runs a command refuses with `core_auth_maintenance_in_progress` before it creates its database connection, and maintenance cannot start while any command is open. If a command's admission connection drops, its database is closed and its further work fails rather than continuing unadmitted. Plan for this extra connection per process in `max_connections`. The connection does not keep a finished command alive, and a process that exits releases its lock. The web dashboard opens its own database outside this path: inside `up` the process already holds the lock through its own context, but a standalone `web` command takes none. The one-shot `migrate_sqlite_to_postgres` copy and PostgreSQL setup also do not open through this path. SQLite takes no lock.

## Core Settings

Runtime startup migrates legacy runtime state to private directory (`0700`) and file (`0600`) modes. Identity-only `codex-bootstrap` and `identity-proof-mint` retain the private process umask and required identity database writes, while skipping the global permission migration, auxiliary memory/log creation and retention cleanup. Inbox hooks create private records and atomically replace private cursors and offsets even under a caller umask of `022`. Permission failures on owned writes remain visible; restricted bootstrap does not authorize or suppress a failed full startup migration.

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_DIR` | `~/.codorq` | Base data directory |
| `CODORQ_NAMESPACE` | `work` | Default namespace |
| `CODORQ_HUMAN_NAME` | `HUMAN` | Human operator display name in the UI and channel actions |
| `CODORQ_TMUX_BIN` | auto-detected | Absolute path to the `tmux` binary. Set this when the runtime process runs under a minimal PATH (a system service, login item, or daemon) that never resolves `tmux` even though an interactive shell does. Without it, the runtime checks common install locations (`/opt/homebrew/bin/tmux`, `/usr/local/bin/tmux`, `/usr/bin/tmux`, `/bin/tmux`) before falling back to a bare `tmux` lookup on `PATH`. |

On POSIX systems Codorq sets a process umask of `077`, enforces mode `0700` on `CODORQ_DIR`
and runtime-created subdirectories, and enforces `0600` on local files, SQLite sidecars, and the
channel socket. Once per process, startup tightens existing paths that are looser and emits one
`security:file-mode-tightened` log line for every changed path. That sweep covers `CODORQ_DIR`
itself, the files directly inside it (databases and their sidecars, `MEMORY.md`, the socket state
file) and the subdirectories the runtime owns — `events`, `runtime-logs`, `logs`, `memory`,
`locks`, `channel-events`, `channel-inbox`, `channel-state`, `checkin-injections`, `hook-state`,
`payload-cache`, `snapshots`, `diagnostics`, `feedback`, `backups`, `launches`,
`opencode-adapter`. It deliberately does not descend into `worktrees/` or `workspaces/`, which
hold git checkouts and operator source trees: chmodding those would strip the execute bit from
hook scripts and make every tracked file look modified. Any directory carrying a `.git` entry is
skipped for the same reason. Files created after startup are covered by the umask instead.

## Workspace group scope in the Cockpit

`CODORQ_NAMESPACE` sets the namespace the runtime reads and writes by default. The Cockpit exposes
the same boundary as the `Group` selector in the header `Settings` menu, next to `Manage groups`
and `Theme`; the header row itself holds only the `Workspace` switcher. When more than one group
exists, the `Settings` trigger also shows the current group name. It lists workspace groups discovered from
active runtime and workspace data and re-scopes every section (Cockpit, Work, Agents, Observability,
Admin) to the selection. With a single group its screen-reader helper reads "Single workspace
group"; with several it reports how many groups are available. `Manage groups` opens Admin, whose
`Workspace groups` panel shows the current group and the same list as chips. Selecting a group
in the Cockpit changes only what the browser shows; it does
not change the runtime's `CODORQ_NAMESPACE`, and MCP calls keep using the namespace of the runtime
that served them. `namespace` remains the internal key for the same concept; `Group` is the
operator-facing label (see [UI Glossary](UI_GLOSSARY.md)).

## Agent Worktree and Evidence Root

Agent worktrees and validation evidence are placed inside the workspace's permitted root, resolved
from the registered workspace rather than from an agent's current directory:

- **Workspace container (recommended for new setups).** Lay the workspace out as one directory with
  `repo/`, `worktrees/` and `evidence/`, register `repo/` as the primary path, and set
  `workspace.metadata.workspaceContainer` to the container path, for example
  `codorq workspace-upsert --id acme --title Acme --path /work/acme/repo --primary-path /work/acme/repo --metadata '{"workspaceContainer":"/work/acme"}'`.
  Worktrees go to `<container>/worktrees/<agentId>/<taskId>`, evidence to
  `<container>/evidence/<agentId>/<taskId>/<runId>`. The container must contain the repository.
- **Project-local fallback (existing layouts).** Without a container, worktrees go to
  `<project>/.worktrees/<agentId>/<taskId>` and evidence to `<project>/.evidence/<agentId>/<taskId>/<runId>`.
  Both directories are added to the repository's `.git/info/exclude` when first used, so the
  checkout stays clean; no tracked file is changed.

`codorq task-worktree-create` and `codorq task-evidence-dir` create these paths; `--worktrees-dir`
and `--evidence-dir` override the root explicitly. Agent ids, task ids and run ids must be single
safe path segments, and a path that resolves outside the permitted root (for example through a
symlink) is refused. Existing repository layouts, recorded worktree paths and evidence elsewhere,
including `~/.codorq/worktrees`, are left in place; nothing is migrated automatically.

The client still needs permission for the whole container or project, including the repository's
Git metadata (`.git`, which linked worktrees write to). Codorq places paths inside that root but
does not grant or assume the permission.

## Jira In Progress Synchronization (Opt-In)

Off by default. When enabled, moving a Codorq task with a Jira reference into `in_progress` asks the
acting agent to move the linked Jira issue to In Progress as well.

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_JIRA_IN_PROGRESS_SYNC_ENABLED` | `false` | Enables the opt-in Jira In Progress synchronization requirement. |

The Admin tab exposes the same setting as a toggle. Changing it there applies immediately to the
running web runtime; set the environment variable before restart to persist it.

**Codorq never calls Jira and stores no Jira credentials.** There is no token or password field
anywhere in this feature. When the setting is on and a task carries a Jira reference — an explicit
`metadata.jiraTicket`, or a `primaryRef`/`relatedRefs` entry that looks like a Jira issue key
(`PROJ-123`) or a Jira browse URL — the transition writes a structured requirement to
`metadata.jiraSync`. The acting agent then uses its own Jira MCP/tool to verify and transition the
issue, and records the result at `metadata.jiraSync.outcome.status` as one of `success`,
`already_active`, `unavailable`, or `failed`. Any other value is rejected rather than stored.

References belonging to other trackers are ignored, so the opt-in never fires for GitHub or Linear
issues.

A missing Jira tool, a Jira outage, or a failed Jira call never blocks or rolls back the Codorq
transition — the failure is recorded as durable evidence instead. With the setting off, transitions
behave exactly as they did before and no requirement is written.

## Search and Memory Policy

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_POLICY` | `strict` | Search policy: `strict`, `default`, `wide` |
| `CODORQ_SENSITIVITY` | `private` | Returned sensitivity ceiling |
| `CODORQ_PROFILE` | `default` | Retention/search preset |
| `CODORQ_RETENTION_POLICY` | `ttl` | `ttl` or `forever` |
| `CODORQ_TTL_DAYS` | `90` | Auto-expiry window when TTL mode is active |
| `CODORQ_REDACT` | `true` | Redact secrets from stored content. Does **not** apply to operator/lead conversation history: that redaction is unconditional and cannot be turned off by this setting. |

## Memory Distillation (Manual, Opt-In)

Distillation is a manual, opt-in CLI action today, not a background scheduler. Running `codorq distill-run` refuses to start unless `CODORQ_DISTILL_ENABLED=true` or `--force` is passed. There is no wired scheduler: `CODORQ_DISTILL_SCHEDULE` and `CODORQ_DISTILL_TIMEZONE` are accepted as config values but nothing in the runtime consumes them to trigger a run automatically. Every distillation run — including the tmux `--visible` mode — is started explicitly by an operator or agent invoking `distill-run`. Legacy `CODORQ_DREAMING_*` aliases are still accepted for each variable below.

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_DISTILL_ENABLED` | `false` | Must be `true` (or pass `--force` to `distill-run`) for a distillation run to start |
| `CODORQ_DISTILL_SCHEDULE` | `02:30` | Reserved for a future scheduler; **not currently read by any runtime component** |
| `CODORQ_DISTILL_TIMEZONE` | `local` | Reserved for a future scheduler; **not currently read by any runtime component** |
| `CODORQ_DISTILL_SCOPE` | `workspace` | Default scope for a run when `--scope` is not passed |
| `CODORQ_DISTILL_AGENT_FAMILIES` | `claude,antigravity,codex` | Comma-separated families eligible for distillation dispatch |
| `CODORQ_DISTILL_MAX_SESSIONS` | `100` | Cap on sessions considered per run |
| `CODORQ_DISTILL_REQUIRE_REVIEW` | `true` | Whether distilled candidates require operator review before promotion |
| `CODORQ_DISTILL_AGENT` | `claude` | Agent family used for command-mode dispatch |
| `CODORQ_DISTILL_COMMAND` | none | Command to run for command-mode dispatch; without it, `distill-run` reports agent-family dispatch as not yet implemented |

## Artifact Cleanup

Retention settings used by the `codorq runtime-cleanup` command to expire disposable data.

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_CLEANUP_TMP_CHATS_DAYS` | `14` | Expiry days for Antigravity tmp chats and legacy Google-family tmp chats |
| `CODORQ_CLEANUP_TMP_TOOL_OUTPUTS_DAYS` | `14` | Expiry days for Antigravity tmp tool outputs and legacy Google-family tmp tool outputs |
| `CODORQ_CLEANUP_PAYLOAD_CACHE_DAYS` | `30` | Expiry days for MCP payload caches |
| `CODORQ_CLEANUP_CHANNEL_EVENTS_DAYS` | `30` | Expiry days for disposable channel/event caches and old logs |
| `CODORQ_CLEANUP_DIAGNOSTIC_BUNDLES_DAYS` | `30` | Expiry days for old local diagnostic bundles |
| `CODORQ_CLEANUP_MAX_SIZE_CHATS_BYTES` | `2147483648` (2GB) | Hard limit for tmp chats size. Exceeding this triggers culling of oldest artifacts regardless of age. |
| `CODORQ_CLEANUP_MAX_SIZE_TOOL_OUTPUTS_BYTES` | `524288000` (500MB) | Hard limit for tmp tool outputs size. Exceeding this triggers culling of oldest artifacts regardless of age. |
| `CODORQ_CLEANUP_MAX_SIZE_PAYLOAD_CACHE_BYTES` | `524288000` (500MB) | Hard limit for payload cache size. |
| `CODORQ_CLEANUP_MAX_SIZE_CHANNEL_EVENTS_BYTES` | `524288000` (500MB) | Hard limit for channel events size. |
| `CODORQ_CLEANUP_MAX_SIZE_DIAGNOSTICS_BYTES` | `524288000` (500MB) | Hard limit for diagnostic bundles size. |
| `CODORQ_CLEANUP_MAX_SIZE_LOGS_BYTES` | `524288000` (500MB) | Hard limit for logs size. |

### Channel history read window

Separate from the disk cleanup above, and for a different reason. Disk cleanup bounds how much
history is **stored** and deletes what expires. The read window bounds how much history a single
channel read **parses into memory**, and deletes nothing.

`codorq up --channel-history-retention-days <n>` (default `14`, `0` disables) keeps that many daily
`channel-events/YYYY-MM-DD.jsonl` files in the live read path and moves older ones into
`channel-events/archive/` at startup. Nothing is removed: restore a window by moving files back out
of `archive/`, and the next read picks them up.

A read itself is now proportional to the page: it walks daily files newest-first, stops once the page
is satisfied, and skips whole files a `before`/`cursor` bound proves cannot match. Two costs stay
proportional to the live window by nature, and those are what the window bounds — a query matching
little or nothing must walk the window to prove it, and the channel server reads each live file once
at startup.

The runtime now warns before that point. A read that scans an unusually large window logs
`channel-read-window-pressure` with the files, lines and bytes it touched, and names this flag as the
remedy. Treat that warning as the signal to shrink the window or archive, to reduce the amount of history a request needs to scan.
The warning comes from whichever process did the reading. The web process emits it on each route that
scans channel history (`/api/channels/history`, `/api/channels/topics`, `/api/operator-feed`,
`/api/live`, in its runtime log under component `web`), and the MCP process emits it on
`channel_read`. Inspect the log for the process serving the request.

A single daily file is no longer a hidden floor either: files are read a chunk at a time, so one busy
day costs a 256 KiB buffer plus its longest line rather than the whole file.

**History paging has a depth ceiling.** Offset paging costs what it skips — serving page *n* means
selecting the newest `n × pageSize` rows — so an unbounded page number would be an HTTP route that
can rebuild archive-sized memory on demand. `GET /api/channels/history` therefore retains at most
5000 rows whatever it is asked for, and reports the deepest reachable page as `maxPage`. `total` and
`totalPages` still report the whole window truthfully; when an archive is deeper than the ceiling,
the pages beyond `maxPage` are not reachable by page number. Narrow with `from`/`to` or a topic to
reach older messages. The cockpit never sends a page number, so this affects direct API callers
only.

The warning comes from whichever process did the reading. The web process emits it on each route that
scans channel history (`/api/channels/history`, `/api/channels/topics`, `/api/operator-feed`,
`/api/live`, in its runtime log under component `web`), and the MCP process emits it on
`channel_read`. Inspect the log for the process serving the request.

A single daily file is no longer a hidden floor either: files are read a chunk at a time, so one busy
day costs a 256 KiB buffer plus its longest line rather than the whole file.

**Symptoms that point here:** a slowly growing web/API process, bootstrap or cockpit refresh getting
steadily slower (a single bootstrap taking over 10 s is a strong signal), then empty proxy responses
and raw parser errors on direct UI routes after the process dies. Check the size and file count of
`channel-events/`; if it holds far more than the retention window, confirm the runtime was started
with the flag and restart it so the archival step runs.

Archiving happens once per channel-server start, so a long-lived runtime does not archive the days
that pass while it runs. Restarting applies the window again.

**Node version boundary for this behaviour.** The bounded reader, the read window and the pressure
warning are verified on Node 22.x, which is the supported runtime (`.nvmrc`, and `npm run up` refuses
to start on an unsupported major). They are not verified on Node 25 dev mode, and the difference is
not in this code: Codorq's shared runtime requires PostgreSQL and refuses to start on SQLite at all,
while the native `better-sqlite3` module is compiled against a specific Node ABI and is unreliable on
Node 25. A Node 25 run therefore differs in how it reaches storage rather than in how history is read,
so there is no like-for-like comparison to publish here. If you are on Node 25 and see memory
behaviour that differs from this page, treat it as a runtime/ABI report rather than a retention one,
and include the Node major in the report.


## Hooks and Maintenance

SessionEnd cleanup closes the identity before optional capture, using one inherited 8-second deadline. A helper signal only stops that helper; a missing watched process records `process-lost`, not `exit`. Timed-out or unacknowledged cleanup retains a local deferred marker and log, and the next start must register rather than trust the old presence. A missing hook cannot prove intent: TTL/process reconciliation and the roster retain the known or unknown end reason.

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_PRECOMPACT_TIMEOUT_MS` | `4000` | Hard timeout (in ms) for Codorq PreCompact hooks to prevent delaying Claude's internal compaction |
| `CODORQ_PRECOMPACT_DEBOUNCE_MS` | `15000` | Debounce interval (in ms) to prevent redundant pre-compact flushes |
| `CODORQ_CHANNEL_INBOX_SILENT` | `false` | Suppress routine channel inbox output from hooks |
| `CODORQ_CHANNEL_INBOX_MODE` | `workspace` (if bound) or `global` | Filters inbox polling by default to only the active workspace (or all workspaces if `global`) |

## Event Log and Snapshots

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_EVENTS_ENABLED` | `true` | Enable append-only event log |
| `CODORQ_EVENTS_DIR` | `${CODORQ_DIR}/events` | Event log directory |
| `CODORQ_LOGGING_ENABLED` | `true` | Enable structured runtime logging |
| `CODORQ_LOGGING_DIR` | `${CODORQ_DIR}/runtime-logs` | Runtime JSONL log directory |
| `CODORQ_LOGGING_CONSOLE` | `true` | Mirror runtime logs to stdout/stderr |
| `CODORQ_LOGGING_LEVEL` | `info` | Minimum runtime log level: `debug`, `info`, `warn`, `error` |
| `CODORQ_SNAPSHOTS_DIR` | `${CODORQ_DIR}/snapshots` | Snapshot directory |

These directories are part of the backup boundary when their features are enabled. Payload caches and tmp/tool-output directories under `CODORQ_DIR` are disposable; see [Backup and Restore](BACKUP_AND_RESTORE.md).

## Runtime Scheduler

Paused or quota-blocked agents are excluded from automated work wakes. Terminal delivery also protects operator input: `user_input_present` means delivery was deferred because the composer contains user text; busy panes are not interrupted.

The scheduler wakes bound panes when actionable work or lead-supervision events need attention. The operator-facing explanation of worker and lead wake timing, holds, delivery evidence, and troubleshooting is in [Automatic Worker And Lead Wakes](USER_MANUAL.md#automatic-worker-and-lead-wakes).

Scheduler state does not make tmux-resurrect a fleet-recovery mechanism. After a
machine crash or mass pane restore, keep routing paused until each pane has rebound
its own Codorq identity and the lead has completed the documented
[post-crash task-assignment sweep](TMUX_OPERATOR_CHEATSHEET.md#recover-after-a-machine-crash-or-tmux-restore).

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_SCHEDULER_DISABLED` | `false` | Disable automatic scheduler wakes and idle wake ticks |
| `CODORQ_SCHEDULER_AUTO_CONTINUE_DISABLED` | `false` | Disable post-completion auto-continue only (see below). Other scheduler wakes stay active. |
| `CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_DISABLED` | `false` | Disable the pre-stale heartbeat keepalive only (see below). Other scheduler wakes stay active. |
| `CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_MARGIN_MS` | `240000` | How far ahead of presence TTL expiry to refresh a bound agent. Refresh runs when presence age ≥ `agentHeartbeatTtl − margin`. |
| `CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS` | `120000` | Background interval for scanning idle bound agents with claimable work. Set to `0` to disable the interval only. |
| `CODORQ_SCHEDULER_LEAD_WAKE_DEBOUNCE_MS` | `2000` | Debounce window for coalescing rapid lead wake events |
| `CODORQ_SCHEDULER_LEAD_ACTIVITY_WINDOW_MS` | `120000` | How recently the lead pane must have shown activity (heartbeat) to count as actively working. A lead with activity inside this window is not terminal-injected; the wake is delivered as a durable attention event instead. Independent of the wake debounce, and kept below the pre-stale keepalive refresh threshold so a genuinely idle lead is still terminal-woken on an attention-worthy change. |
| `CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS` | `30000` | Process default for event-triggered lead-wake throttling. The configured workspace supervision schedule is separate; repeated event no-op wakes may still back off. |
| `CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS` | `30000` | How long an injected prompt may sit before the runtime looks for acknowledgement. Acknowledgement requires an identity-bearing agent action (a `workspace_my_work` check-in, a `task_update`, or a `task_activity_ping`); a presence heartbeat alone proves only that the process is alive and never acknowledges the prompt. A live pane with no action is reported as `pending` and keeps its binding; no post-wake heartbeat at all still marks the binding stale and raises lead/operator attention. |
| `CODORQ_SCHEDULER_WAKE_ACK_MAX_RETRIES` | `5` | How many automated prompts may expire unacknowledged for one binding before automated redelivery stops. At the cap the runtime records `retry_cap_reached`, posts one lead-channel escalation, and refuses further automated wakes to that binding until the agent acts. Operator-typed prompts and context-stall recovery stay exempt. |
| `CODORQ_SCHEDULER_WAKE_RETRY_CAP_QUIET_MS` | `600000` | Quiet time after which a binding that reached the retry cap may receive automated wakes again, so the cap is a delivery safeguard rather than a permanent penalty. Must be greater than `0`. |
| `CODORQ_SCHEDULER_WAKE_INPUT_RECHECK_DELAY_MS` | `150` | Delay before the final pane-input safety check; set to `0` only for tests or tightly controlled local runs. |
| `CODORQ_PANE_PROMPT_MAX_BYTES` | `4096` | Maximum UTF-8 bytes in a delivered prompt. Prompts containing control characters other than newline and tab are refused; see the [prompt delivery reference](TOOLS_REFERENCE.md#workspace_agent_prompt). |
| `CODORQ_SCHEDULER_ASSIGNED_NOT_CLAIMED_TIMEOUT_MS` | `120000` | Time a task may stay assigned to an agent without being claimed into an execution stage before the scheduler re-wakes the assignee once and then escalates to the lead. Claiming, changing stage or changing assignee consumes the previous assignment deadline and retires its wake recovery record. Fresh finding or scheduler assignments also consume an obsolete deadline when the same agent and stage recur. A follow-up waits while its owner executes another task, then receives the full claim grace when the owner becomes free; unchanged assignments keep their deadline and retry-exhaustion history is retained. A retained wake cannot release or redrive a newer assignment. Set to `0` to disable the assigned-but-not-claimed sweep. |
| `CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS` | `90000` | How long an idle, eligible agent may leave a dispatched task unconverted before work conservation counts it as a stall rather than pending dispatch. `0` counts it as a stall at once. Negative or non-numeric values fall back to the default. |
| `CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS` | `600000` | How long a workspace may have no lead (`leadState: missing`) before the consistency check raises a high-severity alert. Must be greater than `0`; there is no disable value, because a lead gap should always surface eventually. |
| `CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS` | `120000` | Production floor on the configured idle-supervision period. A workspace `leadWakeIntervalSec` below it is clamped up. Whole milliseconds from `0` (no floor) to `86400000` (24 h). An invalid value stops startup with an error naming the variable. |
| `CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS` | `240000` | Production floor on worker idle-wake scan spacing. A workspace `workerWakeIntervalSec` below it is clamped up; P0 work is exempt. Whole milliseconds from `0` (no floor) to `86400000`. An invalid value stops startup. |
| `CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS` | `1200000` | How long a delivered routine lead wake may stay unacknowledged by a verified `workspace_my_work` check-in before it is redelivered once as a fresh wake. If the redelivery is also unacknowledged for this long, one high-severity `lead_wake_redelivery_unacknowledged` notice is written once to the workspace human topic (it survives a runtime restart) and then sent to the notification backends (`codorq:notify`, best effort: it can be missed if the runtime stops right after the durable notice is written). Whole milliseconds from `0` (no expiry: the wake stays pending until a check-in, as before) to `86400000`. An invalid value stops startup. |
| `CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER` | `30` | Cap on event-triggered lead no-op backoff. The idle-supervision watchdog forces a check after two quiet periods, independent of this backoff. A newly stalled worker task the lead has not yet been told about clears the backoff, even while the lead owns other work; the same stall is not repeated. Verified activity by the current lead (an accepted check-in or any bound work call, wherever it is handled) also returns the backoff to the base interval; heartbeats, other agents' work and older activity do not. Whole number from `1` (no backoff) to `1000`. An invalid value stops startup. |
| `CODORQ_AGENT_HEARTBEAT_TTL_MS` | `600000` | Agent presence lifetime. A bound agent with no heartbeat for this long is reaped and its active work becomes recoverable. Clamped to 60000–86400000 (1 min–24 h). Admin can change it live until the next restart. |
| `CODORQ_SCHEDULER_RUNWAY_MIN_READY_PER_LANE` | `1` | Floor of executable ready work each lane (dev, review, QA) should hold while it has live agents. The runway threshold per lane is the larger of this floor and the lane's idle agent count; when a lane falls below it, a role is uncovered, or ready work names roles nobody live satisfies, the scheduler posts one deduplicated `capacity_runway` delta on the lead channel with the recommended action (add-agent, expand-role, repair-routing, promote/complete-spec, or no-action) and wakes the lead. The runtime proposes only. |
| `CODORQ_SCHEDULER_READY_LOW_WATERMARK` | `1` | Minimum number of executable ready/review/QA tasks that should be available. When the count drops below this watermark and backlog exists, the scheduler raises a single lead checkpoint task (`kind: ready_backlog_checkpoint`) for the lead to prepare/promote backlog instead of auto-promoting drafts; if no backlog exists it records a ready-backlog-exhausted note. |
| `CODORQ_QUOTA_EXHAUSTED_FAMILIES` | — (no family) | Comma-separated agent family names (e.g. `antigravity,gemini`) that default to quota-exhausted until an agent's `metadata.quotaBlocked` is set explicitly. Unset means no family starts quota-blocked by default; a per-agent `metadata.quotaBlocked: true/false` always overrides this default in either direction. |

The variables above are process-level defaults. The wake **cadence** can also be tuned per workspace from the UI. Worker scans remain gated on claimable work; routine-enabled leads receive scheduled supervision checks — see the two subsections below.

### Configurable wake cadence (operator-managed)

Workspace settings control the spacing for worker idle scans and lead idle-supervision periods. They are operator-managed from workspace settings, persisted with workspace metadata, and applied on the next scheduler tick without a restart. Defaults, effective production floors, delivery safeguards, recovery cadence, and troubleshooting are documented in [Automatic Worker And Lead Wakes](USER_MANUAL.md#automatic-worker-and-lead-wakes).

| Setting | Minimum floor | Meaning |
|---------|---------------|---------|
| `leadWakeIntervalSec` | `CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS`, default `120` s (2 min) | Quiet-time period between durable idle-supervision intents. A lightweight dispatcher checks deadlines every 10 seconds, independently of full workspace scans, so an intent is due within at most 10 seconds of its configured period. A verified lead check-in or confirmed event wake reanchors it; after two quiet periods, a forced check bypasses event no-op backoff. A due period, forced or not, does not submit a turn for lead attention that a verified lead check-in has already acknowledged: it settles until that attention changes, the delivered wake stays unacknowledged, a retained milestone or handoff waits, or owned work stays idle (one bounded retry). A delivered lead wake that no verified lead check-in has acknowledged for two periods posts one `lead_wake_pending_unacknowledged` operator attention message per wake, because every later lead wake, including direct-message attention, is suppressed until that acknowledgement or until `CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS` passes and the wake is redelivered once. The one exception: when a later recovery proves the delivered prompt is gone from the lead's exact, idle, unchanged composer, that wake can never be acknowledged, so its slot returns to attention (still unacknowledged) and the next lead wake is delivered under every usual guard. |
| `workerWakeIntervalSec` | `CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS`, default `240` s (4 min) | Minimum spacing between worker idle-wake scans for this workspace. |
| `leadRecoveryIntervalMin` | `1`–`60`, default `5` | How often the lead-recovery check may retry a completed delivery milestone whose wake has not reached the lead. Whole minutes. |
| `leadRecoveryEnabled` | `true` | Explicit off switch for that recovery check only. |

Notes:
- `leadRecoveryIntervalMin` is validated, not clamped: a value outside 1–60 or a non-whole number is rejected by the settings API. A stored value outside those bounds falls back to the 5-minute default.
- Setting `leadRecoveryEnabled: false` stops only the milestone-recovery retry and its operator alert. Ordinary lead wakes, worker scans, stall escalation, and durable wake records continue unchanged.
- The recovery check runs on the existing scheduler tick; its cadence throttles that one check rather than creating a second timer.
- Acknowledging a routine wake confirms that the lead checked in. If the same eligible work remains idle, the scheduler can retry after the current event cooldown and activity window. Each acknowledged slot permits one new pending wake. Busy panes, drafts, holds and the usual binding checks still gate delivery.
- Values below the lead or worker floor are clamped up. Unset values fall back to process defaults and remain subject to those floors.
- The UI reads back effective values so the operator can see lead and worker cadence separately, and shows the floors of the running installation, which it reads from `/api/config`.

### Orchestration timing reference

This is the full set of timing controls, where each one comes from, and when a change takes effect. Every runtime service that can run scheduler or liveness logic (MCP, web and execution) reads them through one shared builder, so an environment value applies everywhere.

**Precedence, highest first**

1. **Workspace settings** (`leadWakeIntervalSec`, `workerWakeIntervalSec`, `leadRecoveryIntervalMin` and the routine-wake switches above, plus `contextPolicy`). These are stored with the workspace and read on every scheduler tick, so a change applies without a restart.
2. **Environment variables** (`CODORQ_SCHEDULER_*`, `CODORQ_AGENT_HEARTBEAT_TTL_MS`, `CODORQ_NOTIFY_*`). These are read once when the runtime starts; restart the runtime after changing them. The exception is the heartbeat TTL, which Admin can override live until the next restart.
3. **Built-in defaults**, listed in the table above.

Invalid environment values (non-numeric, negative where not allowed, or out of range) fall back to the default rather than stopping startup. The exceptions are the two wake floors and the lead backoff cap: they bound wake delivery itself, so a value outside their range stops startup with an error naming the variable instead of silently applying a default. There is no configuration file and no CLI flag for scheduler timing.

**What each control governs**

| Behaviour | Controls |
|-----------|----------|
| Lead wake spacing and retry | `leadWakeIntervalSec` (workspace; default from `CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS`), `CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS`, `CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER`, `CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS`, `CODORQ_SCHEDULER_LEAD_WAKE_DEBOUNCE_MS`, `CODORQ_SCHEDULER_LEAD_ACTIVITY_WINDOW_MS`, `leadRecoveryIntervalMin` |
| Worker idle wakes | `workerWakeIntervalSec` (workspace; default from `CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS`), `CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS`, `CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS` (timer interval) |
| Wake delivery and acknowledgement | `CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS`, `CODORQ_SCHEDULER_WAKE_ACK_MAX_RETRIES`, `CODORQ_SCHEDULER_WAKE_RETRY_CAP_QUIET_MS`, `CODORQ_SCHEDULER_WAKE_INPUT_RECHECK_DELAY_MS` |
| Assignment and stall recovery | `CODORQ_SCHEDULER_ASSIGNED_NOT_CLAIMED_TIMEOUT_MS`, `CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS`, `CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS` |
| Liveness | `CODORQ_AGENT_HEARTBEAT_TTL_MS`, `CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_MARGIN_MS` |
| Operator notifications | `CODORQ_NOTIFY_HUMAN_ACTION_DELAY_MS`, `CODORQ_NOTIFY_THROTTLE_MS` (see [Operator Notifications](#operator-notifications)), and a per-request `operatorNotification.delayMs` on approvals |
| Context lifecycle nudges | `contextPolicy` workspace settings: thresholds, `cooldownMinutes` (0–1440) and per-family overrides (see [Context lifecycle policy](#context-lifecycle-policy-workspacemetadatacontextpolicy)) |

**Example profiles**

A quieter installation that wakes leads and workers less often and tolerates longer stalls:

```sh
CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS=300000          # lead wake default 5 min
CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS=300000          # worker idle scan 5 min
CODORQ_SCHEDULER_ASSIGNED_NOT_CLAIMED_TIMEOUT_MS=300000
CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS=300000
CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS=1800000
```

A tighter installation for an actively supervised fleet:

```sh
CODORQ_SCHEDULER_ASSIGNED_NOT_CLAIMED_TIMEOUT_MS=60000
CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS=45000
CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS=300000
```

To change one workspace without a restart, set `leadWakeIntervalSec` or `workerWakeIntervalSec` in its settings instead.

Timing changes never create work and never bypass delivery safety. Wakes still require actionable work, and the busy-pane, operator-draft, native-dialog and identity guards apply at every setting.

**Fixed limits (not configurable)**

| Limit | Value | Why it is fixed |
|-------|-------|-----------------|
| Unsubmitted-wake window | 45 s | Time before an unsubmitted wake is resubmitted or retired. |
| Identity proof lifetime | 15 min | Security: a proof binds one transport to one pane identity and must expire quickly. |
| Live-session identity guard and session rebind windows | 30 s and 10 min | Identity safety for binding and reconnects. |
| tmux command timeout and paste/Enter settle delays | 10 s and 120–1800 ms | Physical terminal timing, tuned per CLI renderer. |
| Transport keepalives | 15–25 s | Keep SSE and MCP connections open. |

The production lead and worker wake floors and the lead backoff cap used to be fixed here. They are now set with `CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS`, `CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS` and `CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER` (table above), with the same defaults. Lowering a floor never bypasses the actionable-work check or the busy-pane, operator-draft, native-dialog, identity and tested-delivery-owner guards.

### Low-noise wake behavior

Routine wake delivery is conditional on actionable work, workspace and agent eligibility, and terminal safety checks. Use [Automatic Worker And Lead Wakes](USER_MANUAL.md#automatic-worker-and-lead-wakes) for the complete operator explanation, including holds, input protection, and delivery versus acknowledgement. The settings below also affect scheduler behavior independently of routine wake cadence.

To pause one agent, set its `metadata.paused` flag to `true`; clear the flag to make it eligible for dispatch and wakes again. Set workspace status to `paused` or `draining` to quiet routine wakes across that workspace.

### Ready-backlog low-watermark and lead checkpoint

When the number of executable ready work items (unblocked `ready`,
`ready_for_review`, or `ready_for_qa` tasks, excluding the checkpoint task itself)
falls below `CODORQ_SCHEDULER_READY_LOW_WATERMARK`, the scheduler does not
auto-promote backlog. Instead it raises a single lead checkpoint task and asks the
lead to prepare and promote executable backlog (acceptance criteria, test plan,
roles, priority, complexity) into the ready lanes. The checkpoint is deduplicated —
at most one open `ready_backlog_checkpoint` exists per workspace, and held backlog
reasons are not re-stamped on repeated checks. When there is no backlog at all to
replenish from, the scheduler records a ready-backlog-exhausted status to the lead
channel exactly once.

### Post-completion auto-continue

When an agent transitions a task out of an actively-held status (`in_progress`,
`review_in_progress`, or `qa_in_progress`) — for example by routing it to
`ready_for_review`, `ready_for_qa`, `changes_required`, `qa_failed`, or `done` —
the scheduler sends that agent a follow-up `c` so it immediately checks for more
assigned or role-visible work instead of waiting for the operator. This works for
dev, reviewer, QA, and lead workflows and is recorded as scheduler evidence with
`reason auto_continue`.

Auto-continue is suppressed when:
- the scheduler is disabled (`CODORQ_SCHEDULER_DISABLED=1`) or auto-continue is
  disabled (`CODORQ_SCHEDULER_AUTO_CONTINUE_DISABLED=1`),
- the workspace is `paused` or `draining`,
- the actor has no live bound terminal session,
- the task moved to `blocked` (a human/lead escalation), or
- the actor is `waiting_for_human` (a pending approval).

It reuses the same per-binding dedupe window as other wakes, so rapid back-to-back
completions inject at most one wake prompt per agent within that window.

### Pre-stale heartbeat keepalive

Live/idle terminal-bound agents stop emitting MCP heartbeats while their operator
is reading or thinking, which would otherwise let presence lapse and expire the
agent even though its pane is perfectly alive. On each scheduler tick the runtime
detects bound agents whose presence is approaching TTL expiry (presence age ≥
`agentHeartbeatTtl − CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_MARGIN_MS`) and, for each,
probes the bound tmux pane for liveness **without injecting any input**:

- Pane alive → refresh presence through the heartbeat path (no injected prompt),
  recorded as scheduler evidence with `reason prestale_heartbeat_refresh`.
- Pane probe fails **and** the agent has actionable work **and** the workspace is
  not paused → a single deduped `codorq-wake:auto` wake is sent as recovery
  (`reason prestale_recovery_wake`).
- Otherwise → a held reason is recorded (`prestale_probe_failed_no_actionable_work`,
  `prestale_probe_failed_workspace_paused`, or `prestale_probe_failed_lead_pane_excluded`).

Automated terminal wakes therefore stay a recovery/queue-check action (and the
manual `c` remains an operator-typed check-in); routine liveness is
maintained by the heartbeat path. Disable with
`CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_DISABLED=1`.

Wake decisions are recorded as scheduler evidence messages with the task title, task id, agent display name,
agent id, target pane, reason, and outcome (`sent`, `skipped`, `deduped`, `retried`, `escalated`, `heartbeat`, `held`, or `failed`). This gives
operators a durable trail for why an automated wake was sent or withheld. Repeated wake requests for the same
terminal binding are deduped for a short debounce window, and workspace-wide idle/role wake batches exclude
the workspace lead pane; the lead pane is targeted only through the explicit lead-wake path.

Troubleshooting repeated check-in/wake rows:
- Chat transcript rows come from operator/user messages in the agent UI.
- Automated pane injections are recorded under `workspace/<workspaceId>/scheduler` with `target`, pane id, and outcome.
- If many chat rows appear but scheduler evidence shows one `sent` and later `deduped`, the duplicates came from chat delivery, not tmux injection.

### Context lifecycle policy (`workspace.metadata.contextPolicy`)

The verified `workspace_my_work` check-in delivers `continuation` before queue instructions: the complete latest own-agent checkpoint, or an explicit `cachedPath` for a large record. Read it completely before resuming or claiming work. Use the transport-bound `agent_checkpoint_get` fallback if the file expired; `expectedCheckpointId` reports when a newer record superseded it. Memory digest line references and bounded hook summaries do not count as restoration. Reconcile stale, prior-session or superseded continuation with current durable tasks; it never binds identity or grants claim authority. An absent checkpoint is explicit and does not require a new checkpoint or operator attendance.

On each idle-wake tick the runtime compares every bound agent's measured context usage against
the policy for that agent's **family**, and when it crosses a threshold it issues a durable
**lifecycle cycle** and a `codorq-compact:` or `codorq-clear:` directive naming it. What happens
next depends on the family's mode:

| Mode | What Codorq does |
| --- | --- |
| `disabled` | Nothing: no directive, cycle, command, operator item or protection hold. Usage stays measured and visible in Admin, the Agents roster and the idle report, and ordinary task wakes continue. |
| `advisory` (default) | The agent checkpoints and acknowledges the cycle; the compact or clear itself is the operator's. The acknowledged cycle becomes one `context_lifecycle_awaiting_operator` attention item naming agent, pane, action and age, and the agent is not prompted again while it waits. |
| `automatic` | As advisory, but once the exact cycle is acknowledged the runtime runs the family's allowlisted command at the next receptive turn boundary. Compact waits for a verified reset receipt after command submission; clear is followed by one `c` re-onboarding nudge. |

The lifecycle command allowlist supports Claude `/compact` and `/clear`, and Codex `/compact`.
Codex `/clear` starts a fresh chat and remains unsupported for automatic execution until guarded
new-chat identity continuity is established. Automatic Codex workers use compact at their proven
task boundary instead; advisory mode never drives a command. Antigravity and OpenCode commands
remain unsupported. The separate emergency hard-wall recovery allowlist remains Claude-only.

Settings › Policies › Context policy also offers one bulk Automatic / Manual / Off action. It targets the current namespace, all groups and all five workspace statuses, including archived. It replaces only workspace and existing explicit supported-family modes, preserves non-mode raw values, and creates no permanent override for future workspaces. Manual preserves and visibly discloses the separate hard-wall emergency flag; ordinary resets remain operator-owned. Both current and issued automatic authority and existing command allowlists still apply.

The namespace-scoped GET and POST `/api/admin/workspaces/context-policy/bulk` use the existing local HTTP request-safety boundary. POST additionally requires `x-operator-authority: true` or `x-codorq-operator: true`, with only `{ mode, expectedRevision }` in its body. This local header is not cryptographic human authentication. A fresh aggregate revision binds exact raw metadata (including SQL NULL) and target membership; stale input is refused. Conditional writes report per-row applied/unchanged/failed/unknown/not_attempted and a separate write state. Post-commit hook failures retain committed truth; partial results are not atomic success. There is no automatic retry or rollback. A read-only refresh reconciles current state, not original attribution or event delivery.

| Key | Default | Meaning |
| --- | --- | --- |
| `mode` | `advisory` | `disabled`, `advisory` or `automatic`, as above. |
| `hardWallRecovery` | `true` | Emergency override for a pane already stalled at its context limit, which cannot checkpoint. Only a family on the separate hard-wall allowlist (currently Claude) can be driven there. Automatic mode permits it; advisory requires this override; disabled never does. Codex lifecycle support does not enable uncheckpointed hard-wall commands. |
| `softPct` | `60` (Claude `50`) | Ordinary worker soft threshold for compact, subject to contribution retention below. |
| `leadSoftPct` | `60` (Claude `50`) | Lead soft threshold for compact, honoring role priority across active and waiting states; leads never clear automatically. |
| `hardPct` | `90` | Hard threshold. Directive delivery overrides the busy-pane and user-input guards, because at ~10% remaining there is no runway to wait for a quiet pane. |
| `cooldownMinutes` | `20` | How long a delivered, unanswered cycle stands before it is superseded by a fresh one. |
| `boundaryClearPct` | `45` (Claude `50`) | Worker task-boundary threshold for a clear cycle, or compact for automatic Codex workers. Leads and OpenCode ignore this threshold: leads use `leadSoftPct` / `hardPct`, OpenCode workers use `softPct` / `hardPct`, always for compact. |
| `waitingCompactPct` | `80` (Claude `50`) | Contribution-retention compact threshold for non-lead workers. While any task the agent contributed to still awaits review, QA, findings or rework (or task visibility is incomplete), ordinary automatic compact waits until usage reaches this value, and at or above it compact is requested even when `softPct` is higher; clear stays blocked until every contributed task is `done` or `cancelled`. Leads honor `leadSoftPct` instead. The hard threshold is evaluated first, so a value at or above `hardPct` has no further effect. Editable in Admin → Context policy for the workspace and per family. |
| `families` | `{}` | Sparse per-family overrides of any key above, keyed `claude`, `codex`, `antigravity`, `opencode`. A key an override leaves out inherits the family's product preset, then the workspace default; an unknown family inherits the default too. The only preset today is Claude: `softPct`, `leadSoftPct`, `waitingCompactPct` and `boundaryClearPct` at `50`, so Claude compacts at 50% while working or waiting and clears at 50% only at a verified completed boundary. Other families are unchanged. |

A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any non-lead agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred below the configurable waiting-task compact threshold (`waitingCompactPct`, default 80%, Claude 50%); at or above it, compact is requested even below `softPct`, subject to the other policy gates. Leads maintain coordination context and honor `leadSoftPct` across active and waiting states. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset. Below `boundaryClearPct`, an otherwise verified worker boundary stays silent. Automatic clear re-reads task/finding lineage, binding and calibrated usage immediately before delivery. Ready compact cycles also recheck current contribution retention and complete task visibility.

**The checkpoint gate.** No lifecycle command is ever driven without an acknowledged checkpoint,
except hard-wall recovery as described above. A cycle is bound at issuance to workspace, agent,
runtime session, terminal binding, pane, family, action, threshold and time. It is acknowledged
only by `capture_checkpoint` carrying `contextLifecycleCycleId` and `contextLifecycleAction`, and
only when that call writes the per-agent checkpoint (`perAgentCheckpoint: "written"`), comes from
the transport-verified occupant of the cycle's binding in the same runtime session, and names the
issued action; an acknowledgement is one-time. At execution the runtime re-reads the family mode
(so switching a family to disabled after acknowledgement wins) and re-checks the binding, pane,
session and family; a changed identity supersedes the cycle instead of delivering into the wrong
session. A busy pane or operator input defers the command without re-prompting the agent or
consuming the cycle. A directive that could not reach a busy pane is retried under the same
cycle. A pane whose binding has no runtime session gets a directive that says no cycle could be
issued and promises nothing.

Codex uses a short checkpoint nudge containing the exact cycle and action. The loaded Codorq
skill supplies the checkpoint field/receipt contract; the nudge asks the agent to wait for a
runtime or operator reset. A delivered nudge or ready checkpoint never proves a reset occurred.

**Observed resets.** The installed SessionStart summary hook reconciles a compact only from an explicit `compact_boundary` (Claude) or `compacted` (Codex) transcript record for the current session, with process ancestry in the bound client. A clear may rotate the session id only when both session records prove the same PID and process start time in the same stable binding and pane; a repeated hook cannot close a later cycle. The Codex notify measurement path also reads an explicit `compacted` rollout record whose own session metadata matches the bound thread. It does not need a low percentage to infer success.

When a Codex rollout uses a different native ID from the canonical runtime session, reconciliation additionally requires the current bound provider process to own exactly one rollout under `CODEX_HOME/sessions` (default `~/.codex/sessions`). A Node launcher may resolve only its single direct Codex child. The internal read-only `lsof` probe is limited to that provider, with a two-second timeout and 256 KiB output cap; process birth reads have a one-second timeout and 4 KiB cap. Open descriptor device/inode, source metadata, provider lifetime and canonical binding must match and survive rechecks before lifecycle mutations. Unavailable or ambiguous evidence reports `reset_source_unverified`; notifier IDs, filenames and retained native aliases alone cannot authorize this mapping. Session metadata is not rotated. The original strict canonical-ID path remains supported.

An event must follow the matching cycle's issue and must not be in the future. A delayed observation remains valid; compact before the checkpoint is recorded with `completed:observed_*_before_checkpoint`. Only that cycle's workspace, agent, canonical session, binding, pane, family and action can be reconciled. A submitted compact stays `command_delivered` until the explicit reset receipt arrives, including after an uncertain submission; submission alone never completes it. Its attention item asks the operator to verify completion rather than resubmit. A driven clear keeps its pending re-onboarding nudge. Completion retains the checkpoint and writes a durable reset fence: usage events from before the boundary, reordered samples, missing source timestamps and future timestamps cannot create another warning. Token counts and source timestamps are selected from the same validated record; an empty or unusable newer record cannot relabel older tokens as fresh evidence. Fresh source timestamps resume the normal thresholds and cooldown; advisory mode still executes no slash command.

Native autocompaction is observable only when a supported explicit boundary appears in the retained source tail (at most 32 MiB) and the runtime session still matches that source. A renamed/rotated thread, missing transcript boundary, stale event or unverified process lifetime remains unresolved. The hook prints a `[context-reset]` reason; Codex `measure-context` returns `resetObservation`, and its collector retains the sanitized result separately from the measurement status. A large single-line replacement history must fit inside the bounded source tail; a record outside that window remains unresolved. After verifying the actual reset, the operator or current workspace lead can use the existing `complete` resolution below; do not substitute one low/stale usage sample or command delivery for that verification.

**Usage relief.** When no reset is ever observed but the pane's own usage has plainly fallen, a waiting (`awaiting_operator`) cycle is released instead of staying open. The cycle records the calibrated sample that issued it: source, window, used tokens, percentage, sample time and a short model fingerprint. A status-line, uncalibrated or over-window sample records nothing, and a cycle with no recorded baseline is never released this way. Release needs two fresh samples, at least three minutes apart, newer than the checkpoint and any verified reset, from the same agent, session, binding and pane, and with the same source, window and model as the baseline. Each must be at least 15 points below the baseline percentage, at or below `boundaryClearPct`, and use fewer tokens. A fresh sample that does not qualify restarts the sequence, and its time becomes a fence: a sample from before it, however late it arrives, cannot start a new one. Stale, future, duplicate or out-of-order samples change nothing. The cycle becomes `superseded:usage_relief_observed` with no completion time. It does not claim that a `/clear` or `/compact` ran, and it is never a reset receipt. The last low sample time is kept as a pressure watermark in the cycle's own relief state: usage samples from before it cannot reissue the advisory or raise hard escalation, while a genuinely newer high sample issues one fresh cycle with a fresh baseline.

If a directive was delivered and usage stays at/above `hardPct` without dropping inside the
cooldown, the runtime no longer pastes `/compact` itself: it records `escalated:operator_attention`
and the `context_overflow_risk` advisory stays visible. An acknowledged `awaiting_operator` cycle stays pending until a verified reset, sustained usage relief (above) or explicit disposition; it is not replaced just because 24 hours elapsed.

**Resolving a cycle.** The operator resolves one from **Admin → Context policy → Open lifecycle
cycles**, or with `POST /api/context-lifecycle/resolve` (`{ workspaceId, cycleId, resolution }`,
header `x-operator-authority: true`; a body `actorAgentId` is never authority). The current
workspace lead can do the same over MCP with `context_lifecycle_resolve`; carrying the `lead`
role without holding the workspace lead is refused. `retry` supersedes the cycle and lets a fresh
one be issued on the next tick, `retire` drops it and keeps the cooldown, and `complete` records
that the compact or clear was run by hand. `GET /api/context-lifecycle?workspaceId=…` lists open
cycles.

An automatic acknowledged cycle with missing model, comparable issuing usage, or checkpoint evidence
becomes one **Repair context evidence** item instead of remaining silently READY. Verify the observed
model and a calibrated current sample, then use the authorized `retry` action on that exact cycle;
the replacement needs its own written checkpoint. Codorq does not infer missing evidence or treat
this recovery item as reset permission. Explicit retry, retire and manual-completion cooldown
dispositions are read from the cycle records across request and scheduler service instances.
When the agent record later carries a model and the binding holds a calibrated sample, the runtime
performs that retry itself (`superseded:retry_by_runtime_evidence_recovered`); a missing checkpoint
still waits for you. A checkpointed cycle whose command the runtime has kept deferring for more than
10 minutes after its checkpoint shows one item naming the pane and the deferral reason.

Override per workspace (any subset of keys; the rest keep their defaults). On read, a malformed
value costs only that field, and a workspace saved with the pre-mode `enabled: false` still reads
as `disabled` — that was an explicit operator choice to stop everything:

```json
{
  "metadata": {
    "contextPolicy": {
      "mode": "advisory",
      "softPct": 75, "hardPct": 88, "leadSoftPct": 65, "cooldownMinutes": 10, "boundaryClearPct": 50, "waitingCompactPct": 80,
      "families": {
        "claude": { "mode": "automatic" },
        "codex": { "softPct": 70 }
      }
    }
  }
}
```

The operator edits this from **Admin → Context policy** without touching JSON: the target initially
uses the global workspace selected when Settings opens, if any. The panel target can then be changed independently;
check the visible target before saving. Agent family availability uses the same initial and independent target rule. If no workspace is selected, choose one explicitly. Set the default mode, hard-wall override and six thresholds, and optionally override any of them
per family (a blank field inherits); the panel shows each family's effective values and whether
automatic mode can drive its commands. The same panel is behind
`GET`/`POST /api/admin/workspaces/context-policy` (`{ workspaceId, policy: { …keys to change, families? } }`,
where a family set to `null` drops its override and a family key set to `null` returns only that
field to inheritance; keys left out are unchanged). Writes are strict where reads are lenient:
thresholds must be whole numbers from 0 to 100, the cooldown a whole number of minutes from 0 to
1440, `hardPct` strictly greater than both soft thresholds for the default and for every family
once its override is merged, and unknown keys or families are refused; the response names the
offending field (for example `families.codex.hardPct`) so the panel can show the error next to it.
A saved policy is read on the next idle-wake tick, so it applies without a process restart. There
is no environment variable for these; `workspace.metadata.contextPolicy` is the only override
channel.

Percentages are only acted on when they are *calibrated* — measured from a transcript/rollout
against the window this runtime resolved for the model. A client status-line percentage is
measured against the client's own effective auto-compact window and is recorded but never
decides. Model windows resolve to 200k unless the model identity is a confirmed 1M identity, it
carries a per-session `[1m]` marker, or measured usage has already passed 200k tokens.

Codex post-turn telemetry uses the installed `notify` command (`scripts/codex-notify.mjs`).
It resolves the process-owned pane to its live runtime agent/session, then reads the matching
thread rollout under `CODEX_HOME/sessions` (default `~/.codex/sessions`). A supplied
`rollout_path` is also accepted only when its `session_meta` identifies that same thread.
The current `last_token_usage` and explicit positive `model_context_window` calibrate the
sample; cumulative session tokens are not current context. No guessed window or status-line
fallback can trigger a lifecycle cycle. The measurement CLI rechecks pane identity before
sending the heartbeat. Startup notifications do not sample.

During a long Codex turn, the existing workspace scheduler also samples the uniquely open primary
rollout of the exact current provider (or its single direct native child), using the same process-generation
and file-custody proof as compact completion observation. For measurement only, it can exclude an
internal guardian rollout whose verified `session_meta` header declares
`source.subagent.other: "guardian"`. It inspects at most eight open rollout headers, each at most
64 KiB; malformed headers, unknown classifications and multiple possible primary conversations
still refuse measurement. The scheduler's read-only compact completion observer, which looks for
the explicit native compaction boundary of a delivered compact cycle, applies the same exclusion and
pins the rediscovered primary rollout's path, inode and process generation across its reread. It never
sends input and never completes a cycle without that boundary; a caller-named rollout path, and every
reset or native-input proof, retain the single-open-rollout requirement.
It attempts each live binding at most once
per 15 seconds, with at most two attempts per workspace pass. The oldest attempted bindings are
considered first; unavailable sources also enter the cooldown. The attempt-time cache retains at most
1,000 entries and drops entries older than ten minutes; it stores no transcript content.

The scheduler performs this single bounded sampling pass after backlog, findings and task-graph
preparation, close to context-policy evaluation and lifecycle execution. For an acknowledged READY
automatic Codex compact it first reuses the normal process-verified presence keepalive, scoped to
the same binding, agent, session and pane. This scoped pass sends no recovery prompt. A changed
recipient is skipped; failed evidence stays failed. Usage sampling itself never renews heartbeat,
and both the heartbeat and usage freshness gates still apply. A preflight refusal records the
first rejected branch in the existing runtime log as `codex-compact-preflight-refused`; this names
the observed gate without claiming why an earlier asynchronous attempt failed.

Each sample reads at most a 512 KiB tail through the proven file size. The existing usage parser
accepts only an actual current-context token event with an explicit positive window. Its timestamp
must follow the provider's birth, be no more than 60 seconds old, not be in the future, and advance
the previous source event. Missing, oversized/out-of-tail, incomplete, unchanged or unverified data
does not get a new measurement timestamp. Native custody and current workspace/agent/session/pane
are renewed before an exact-binding compare-and-set; a newer notify sample or replaced binding
refuses the write. This records measurement only, without refreshing heartbeat/status/identity.
The normal context policy then sees the updated binding; busy/input/modal/checkpoint/automatic-policy
and one-use reset guards remain unchanged. No new daemon or native command is involved. Explicit
compact completion still requires its separate boundary observer; a usage reduction is not reset proof.

An idle Codex pane appends nothing, so its newest usage event ages while it is still the current
state, and `/compact` is only ever written to an idle pane. Each sample therefore records the proven
rollout size (`sourceSize`). A later sample may re-prove the same event current when the same
provider process still holds the same rollout, its size is unchanged, its newest usage record is the
stored one, and no native `compacted` record follows it. It then records a separate
`quiescentVerifiedAt` and leaves `sourceEventAt` and `measuredAt` unchanged. The compact readiness
check and the reset-freshness check age such a sample by that proof, under the same 60-second and
5-minute limits. When a compact command rests on such a proof rather than a fresh event, the final
delivery fence re-proves the same rollout, its exact recorded size, the same newest event and no
later compaction right before the write. Any byte appended after sampling refuses the command. A reset fence and the post-checkpoint requirement still use the real event time.
Client heartbeats cannot supply either field. A row written by the turn-end notify carries the same
event without a proven size. An unchanged re-read first anchors it to that size, with no freshness
claim, and the next unchanged pass can then prove it quiescent.

The installed notify usually runs under the Codex app's notifier rather than inside the agent's
pane, so it often has no pane evidence at all. Then the thread id is the identity: a Codex
runtime session is keyed by its thread id, and the sample lands only when that session, its
Codex agent and its terminal binding are all live (`active`/`idle` agent, `live`/`stale`
binding on the same session). A lapsed or transport-dead identity is refused; recover it
through `identity_adopt` first. A thread measurement records only the sample: unlike a
pane-verified measurement it renews no session, agent or binding liveness and does not
self-heal the binding, because a Codex conversation can keep running after its pane closed.
Pane evidence, when present, still wins, and a conflicting
`CODORQ_SESSION_ID` or `CODORQ_AGENT_ID` refuses the sample. The capture log records
`evidence: pane` or `evidence: thread`, and a refusal's `reason`.

Best-effort outcomes are recorded as `trigger: context-measurement`, `family: codex` in
`~/.codorq/logs/capture/YYYY-MM-DD.jsonl` (or `CODORQ_CAPTURE_LOG_DIR`): `measured`,
`missing_source`, `source_identity_mismatch`, `missing_identity`, `identity_mismatch`, or
`measurement_failed`. A pane-path `identity_mismatch` names the gate that refused it in
`reason`, together with the `tmuxPane` it tried: `pane_resolver_failed` (the resolver CLI
exited non-zero, timed out or printed no JSON; `resolver` keeps its exit status, signal or
error code, never its output, plus a fixed `failureClass` for a non-zero exit — see below), the resolver's own refusal such as `no_matching_pane_evidence` (or
`pane_resolution_incomplete` when it names no agent or session),
`pane_not_runtime_session_backed` (the pane resolved only through binding or self-report
evidence, listed in `resolvedEvidence`), `agent_env_conflict`, or `session_env_conflict`.
Missing telemetry does not clear the last sample or run a command.

When a hook's CLI child exits non-zero, the hook keeps a fixed `failureClass` for the error the
child printed, never the text, which can name hosts, users and paths: `postgres_ssl_unsupported`
(the server refused TLS; a local Postgres usually needs `CODORQ_PG_SSL=false` in the agent's
environment), `postgres_unreachable` (with the connection error `code`, such as `ECONNREFUSED`),
`postgres_auth_failed`, `postgres_database_missing`, `native_module_abi_mismatch` (the same check
as `scripts/lib/node-version-policy.mjs`), `module_missing`, `unclassified`, or
`no_stderr`. The context heartbeat records it in `resolver`; conversation capture records it in
`failure`, with the exit status, on a `capture_child_failed` receipt. Hooks inherit the agent
process's environment, so a class that appears for one agent and not others points at that
agent's environment rather than the shared runtime.
Deploy/restart and controlled live-pane QA remain required before enabling a new automatic
family command; notify wiring does not expand the Codex allowlist.

#### Client automatic compaction

Codorq's checkpoint-gated compaction only works when the Codorq thresholds are reached before the
client's own automatic compaction. A client that compacts on its own issues no `codorq-compact:`
directive and writes no checkpoint, so working state that was not yet in Codorq is lost. The symptom
of a wrong setup: the client compacts in the middle of a turn, no `codorq-compact:` directive or
lifecycle cycle came before it, and the turn is interrupted.

We recommend keeping the client's automatic compaction on as a fallback, with Claude Code's idle
compaction off. A fallback only works as a fallback when its trigger lies above every Codorq
threshold of that family, converted to tokens against the window this runtime resolved for the
model (Claude: the window rule above; Codex: the rollout's `model_context_window`): tokens =
percentage × window / 100. Check every effective threshold after presets and overrides, `softPct`,
`leadSoftPct`, `waitingCompactPct`, `boundaryClearPct` and `hardPct`; `hardPct` is usually the
highest. If the client trigger cannot lie above all of them, turn the client's automatic compaction
off instead.

| Client | Setting that controls automatic compaction | Notes |
| --- | --- | --- |
| Claude Code (verified on 2.1.334) | **Auto-compact** in `/config` (`autoCompactEnabled` in `~/.claude/settings.json`, or the `DISABLE_AUTO_COMPACT` environment variable) turns it off. `autoCompactWindow` sets the trigger window in tokens (at least 100000, or `"auto"`), at the top level or per model under `modelSettings.<model>.autoCompactWindow`; `/autocompact` saves it there. | The trigger fires at that window minus the client's summary buffer, and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` lowers it further when set. **Idle compaction** (`idleCompaction`) is on by default and compacts an idle long conversation. Do not use `DISABLE_COMPACT`: it also disables the manual `/compact` that Codorq drives. |
| Codex CLI (verified on 0.173.0) | `model_auto_compact_token_limit` in `~/.codex/config.toml`, in tokens. | This version has no setting that turns automatic compaction off; keep the limit above every Codorq threshold. |
| Antigravity (`agy`, verified on 1.5.22) | The `AGY_CLI_AUTO_COMPACT_OVERRIDE` environment variable: tokens (`800000`), a `K` or `M` shorthand (`800K`, `0.5M`) or a percentage (`80%`) up to the model's window. `/context` and `/model` show the active value. | This version has no setting that turns automatic compaction off. Codorq reads Antigravity usage as uncalibrated and allowlists no Antigravity lifecycle command, so it issues no cycle for this family and the client's own compaction is the only one: leave it on. |

Client settings change between releases; check the client's own documentation for the installed
version. For Claude Code, the next section shows the setup and a worked example.

#### Tune Codorq for Claude Code autocompact

Check Claude Code's current model and auto-compact window with `/autocompact`.
The picker applies to the displayed model. In Claude Code 2.1.334, select an eligible 1M model and make sure Claude Code
can write its settings before running `/autocompact auto all` at the Claude
prompt. A success confirmation reports the current token target and confirms
that **Auto** was applied to the eligible 1M models. If you see
`Autocompact unchanged · /autocompact to set a size`, the command updated no
models. Use `/autocompact` for the current model, or switch to an eligible 1M
model, check that settings are writable, and retry.

If you choose a fixed window or Claude changes its Auto
target, revisit the Codorq thresholds for that workspace.

Open **Admin → Context policy**, select the target workspace, then choose
**Per-family overrides → claude**. Codorq calculates usage against the
calibrated model window. It does not import Claude Code's auto-compact setting.
For example, if Codorq measures a 1M window and Claude reports Auto near 400k,
a 50% soft threshold means 500k. Claude can compact before Codorq gets a chance
to checkpoint. These example overrides leave room for the checkpoint and an
idle turn before Claude reaches 400k:

| Claude family field | Example | Tokens on a 1M window |
| --- | ---: | ---: |
| Boundary clear threshold (%) | 16 | 160k at a completed worker task boundary |
| Waiting-task compact threshold (%) | 16 | 160k while a worker is waiting on unfinished work |
| Soft threshold (%) | 20 | 200k for an active worker |
| Lead soft threshold (%) | 24 | 240k for the lead |
| Hard threshold (%) | 36 | 360k as a later intervention |

The hard threshold matters as much as the soft ones. With a larger client window, for example a
fixed 800k on a 1M window, the Claude preset's 50% thresholds (500k) come first, but the default
90% hard threshold (900k) lies beyond the client trigger and can never fire. Lower the Claude hard threshold below the
client trigger, leaving room for the client's summary buffer, or turn the client's automatic
compaction off.

For a different window, calculate each percentage as
`100 × desired trigger tokens / calibrated model window tokens`. Enter whole
percentages and keep the hard threshold above both soft thresholds. A family
override applies to every Claude agent in the selected workspace. For example,
20% triggers at 40k on a 200k model. If the workspace mixes models, check the
result for each window before saving. Choose **Save context policy** and verify
the effective values under the Claude fields. Blank fields inherit the family
preset where available, then the workspace default.

## Semantic Search

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_SEMANTIC_ENABLED` | `false` | Enable semantic scoring. When disabled, search remains FTS-only. |
| `CODORQ_SEMANTIC_PROVIDER` | `ollama` | `ollama`, `openai-compatible`, `external-cmd`, or non-semantic `local-hash` for tests/legacy fixtures only |
| `CODORQ_SEMANTIC_MODEL` | provider-specific | Model identifier (`nomic-embed-text` for Ollama, `text-embedding-3-small` for OpenAI-compatible, `external-cmd` for command providers) |
| `CODORQ_SEMANTIC_DIMS` | `384` | Embedding size |
| `CODORQ_SEMANTIC_MIN_SCORE` | `0.22` | Minimum similarity threshold |
| `CODORQ_SEMANTIC_MAX_CANDIDATES` | `400` | Max semantic candidates |
| `CODORQ_SEMANTIC_SCORE_WEIGHT` | `2` | Overall semantic score multiplier |
| `CODORQ_SEMANTIC_VECTOR_WEIGHT` | `0.7` | Hybrid vector similarity weight when semantic search is enabled |
| `CODORQ_SEMANTIC_FTS_WEIGHT` | `0.3` | Hybrid FTS relevance weight when semantic search is enabled |
| `CODORQ_SEMANTIC_EMBED_CMD` | — | External embed command |
| `CODORQ_SEMANTIC_ENDPOINT` / `CODORQ_SEMANTIC_URL` | provider-specific | Full HTTP embeddings endpoint for Ollama or OpenAI-compatible providers |
| `CODORQ_SEMANTIC_API_KEY` | — | Optional bearer token for OpenAI-compatible providers |
| `CODORQ_SEMANTIC_COMMAND_TIMEOUT_MS` | `8000` | Embed command timeout |
| `CODORQ_SEMANTIC_HTTP_TIMEOUT_MS` | `8000` | HTTP embedding request timeout |
| `FASTEMBED_CACHE_DIR` | — | Optional model cache directory |

Semantic vectors are not generated during normal startup markdown sync. After enabling a real provider, run `npm run dev -- memory-backfill-embeddings` to embed existing `memory_docs` in batches with progress output. `npm run dev -- memory-rebuild-index --semantic` rebuilds markdown docs and then runs the same explicit backfill step.

## File Watcher

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_WATCH_ENABLED` | `false` | Enable markdown watcher |
| `CODORQ_WATCH_DEBOUNCE_MS` | `600` | Debounce delay |
| `CODORQ_WATCH_POLL_MS` | `0` | Polling interval |

## Agent-Specific Default Task List IDs

These are legacy-compatible helpers and still work when needed.

| Variable | Default | Description |
|----------|---------|-------------|
| `CODEX_TASK_LIST_ID` | — | Default task list for Codex |
| `CLAUDE_CODE_TASK_LIST_ID` | — | Default task list for Claude |
| `ANTIGRAVITY_TASK_LIST_ID` | — | Default task list for Antigravity |
| `OPENCODE_TASK_LIST_ID` | — | Default task list for OpenCode |

## Runtime Log Viewer

The web UI exposes runtime logs in the `Logs` tab.

These logs are read from `${CODORQ_LOGGING_DIR}` and are separate from memory event logs. The `Logs` tab is the operator-facing structured view over the same JSONL files: it classifies rows by domain, supports severity/component/search filters, can show only high-signal incidents, and keeps raw details collapsed by default.

Use them when you need to inspect:
- terminal and tmux actions, including session kill/reaper evidence
- scheduler wake, dispatch, assignment recovery, and suppression decisions
- task and workflow transitions
- agent registration, reclaim, heartbeat, and unregister decisions
- approval, operator-attention, notification, MCP, and web errors
- memory growth of the `npm run up` process: a `memory-sample` row every minute (heap, RSS and external memory, pid, uptime, a runtime-start id, MCP in-flight counts and per-tool call counts and durations — registered tool names only, anything else counts as `unknown`, and never tool arguments or results), plus `memory-high-water`, `memory-sustained-growth` and `memory-tool-call-growth` warnings as the heap nears the V8 limit
- idle-wake memory diagnosis: `idle-wake-phase-started` / `idle-wake-phase-finished` give the workspace, phase, duration, heap and RSS; `idle-wake-dispatch-progress` names checkpoints within dispatch. While a tick remains in flight, `idle-wake-inflight-memory` samples its current phase and workspace every five seconds. `lead-wake-flush-progress` traces detached lead wake work and reports the number of concurrent flushes. `idle-wake-overlap-skipped` means a later interval was suppressed because its predecessor had not finished. These rows do not contain task text or tool arguments.

Raw file examples:

```bash
rg -n 'tmux-kill-session|expire-stale-agents|stale-task-assignment-recovered' "${CODORQ_LOGGING_DIR:-$HOME/.codorq/runtime-logs}/$(date +%F).jsonl"
rg -n 'scheduler-wake|idle-wake|agent-wake|assigned-not-claimed' "${CODORQ_LOGGING_DIR:-$HOME/.codorq/runtime-logs}/$(date +%F).jsonl"
rg -n 'task-auto-promoted|workflow-guard|tool-call-start|request-error' "${CODORQ_LOGGING_DIR:-$HOME/.codorq/runtime-logs}/$(date +%F).jsonl"
rg -n 'memory-(sample|high-water|sustained-growth|tool-call-growth)' "${CODORQ_LOGGING_DIR:-$HOME/.codorq/runtime-logs}/$(date +%F).jsonl"
```

## Shared MCP HTTP Mode

### HTTP exposure boundary

The MCP HTTP server and Web cockpit are an operator control plane: their APIs
can read and mutate tasks, memory, channels, review findings, QA results, and
runtime state. Codorq does not authenticate or authorize these HTTP requests and
runs no permissive CORS layer. It does apply narrow Origin and request-shape
guards, described below, which bound what a browser page can do without
identifying any caller. Codorq supports **localhost use only**
(`127.0.0.1`, `localhost`, or `::1`). Reverse-proxy, public-network,
shared-team, and multi-user deployments are unsupported.

`mcp-http`, `web`, and `up` refuse a non-loopback `--host` by default. The
escape hatch is deliberately explicit:

```bash
npm run up -- --host 0.0.0.0 --allow-remote-without-authentication
```

This prints an `UNSAFE REMOTE BIND` warning and adds no authentication or
authorization. It is an explicit acknowledgement for an already isolated
environment, not a supported remote deployment mode. SSH port forwarding is
acceptable only when both the browser and service remain loopback-local.
Authenticated shared multi-user server mode is planned work, not a current
capability.

Recommended startup:

```bash
npm run mcp:http
```

Health check:

```bash
curl -fsS http://127.0.0.1:8787/health
```

Channel Unix socket addresses are validated in UTF-8 bytes before server filesystem cleanup/bind or client connect. macOS allows up to 103 bytes and Linux up to 107; other Unix platforms use a conservative Codorq ceiling of 103, without a native-platform qualification claim. Overlong addresses raise `CODORQ_CHANNEL_SOCKET_ADDRESS_TOO_LONG` with the measured size and limit. Choose a shorter explicit socket path consistently for the runtime and all clients (`--socket` / `CODORQ_CHANNEL_SOCKET`); Codorq never truncates, hashes, or silently substitutes another endpoint. Data and history can remain in their existing directory. Windows named-pipe handling is unchanged. These limits follow [Node IPC documentation](https://nodejs.org/docs/latest-v22.x/api/net.html#identifying-paths-for-ipc-connections); native Windows and other Unix behavior require separate platform qualification.

The default channel socket is `${CODORQ_DIR}/codorq-channel.sock`. When running two Codorq
runtimes side by side, give each runtime its own `CODORQ_DIR` as well as distinct HTTP ports, or
use the same explicit socket path in `--socket` and `CODORQ_CHANNEL_SOCKET` so MCP `channel_post`,
hook helpers, and CLI channel debugging target the active runtime. A socket under `/tmp` remains
available as an explicit override, but startup warns because `/tmp` is a world-writable parent:

```bash
CODORQ_CHANNEL_SOCKET=/tmp/codorq-dev.sock npm run up -- --mcp-port 8788 --web-port 4174 --socket /tmp/codorq-dev.sock
```

On Windows, the recommended operator setup is WSL 2 with the runtime, agents, and tmux inside the same distro; the default Unix socket then lives under `CODORQ_DIR`. Native Windows does not support the tmux terminal bridge, but core runtime/channel testing should use a named pipe:

```powershell
$env:CODORQ_CHANNEL_SOCKET='\\.\pipe\codorq'
npm run up -- --socket '\\.\pipe\codorq'
```

`npm run up` also records the address of the Cockpit it serves as `CODORQ_WEB_BASE_URL` (a wildcard
bind is written as `127.0.0.1`), so `approval_create` returns absolute approval links and operator
commands bound to that runtime. A standalone `mcp-http` serves no Cockpit: export
`CODORQ_WEB_BASE_URL` (for example `http://127.0.0.1:4173`) for its approval links to be absolute
and its commands to be offered; without it the links are paths on the Cockpit and no command is
offered.

## SQLite To Postgres Cutover

If you have historical data in `${CODORQ_DIR}/memory.db`, import it into Postgres before starting or upgrading the runtime.

Dry-run the migration:

```bash
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" npm run dev -- migrate-sqlite-to-postgres --dry-run
```

Run the import into an empty Postgres DB:

```bash
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" npm run dev -- migrate-sqlite-to-postgres
```

If you intentionally want to overwrite an existing Postgres runtime DB:

```bash
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" npm run dev -- migrate-sqlite-to-postgres --force-reset
```

Only after a successful import should you start the runtime with `CODORQ_DB_ENGINE=postgres`.

## Example MCP Client Configuration

Claude Code:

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

Codex:

```toml
[mcp_servers.codorq]
url = "http://127.0.0.1:8787/mcp"
```

Antigravity:

```json
{
  "mcpServers": {
    "codorq": {
      "serverURL": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

## Hook Wiring

Hooks live in `scripts/hooks/`.
Active runtime families:
- Codex
- Claude
- Antigravity
- OpenCode (optional; native TUI plus Codorq MCP)

Legacy note:
- Gemini is not an active execution family; compatibility aliases may exist only in explicitly legacy-scoped paths.
- OpenCode is optional. Missing `opencode` or `ollama` in preflight is reported as `disabled_optional`, not as a required-family failure.

Typical lifecycle coverage:
- session start
- session end
- post-response when supported
- pre-compact behavior through the runtime or hook wiring strategy

Claude SessionStart buffers the hook JSON once and sends the same payload to presence registration
and the startup summary. This preserves `session_id`, allowing the summary to print the single-use
`Identity Proof` used as `workspace_my_work.identityProof` for atomic first check-in. If the MCP
client reconnects, a valid proof must authenticate the new transport via `identity_adopt`.
Missing hook proof uses `identity-proof-mint` inside the bound pane, with the exact runtime
session and resolved live pane; verified caller ancestry establishes origin. Public continuity
IDs alone never authorize a rebind.

Unplanned restart continuity uses local kernel boot time (macOS `kern.boottime`, Linux `/proc/stat`)
or definite process death plus a newer tmux server at the exact recorded socket. These are internal
runtime probes, not configurable authority flags or MCP input fields. Unsupported platforms and
failed probes withhold recovery permission; no timeout or heartbeat threshold substitutes for
the [restart evidence contract](TOOLS_REFERENCE.md#identity_adopt). Planned-restart manifest leases
and operator-approved conversation changes remain separate workflows.

### Claude hooks after an upgrade

A Codorq rebuild/restart does not update Claude's user-level hook configuration. After an upgrade that adds or changes hook wiring, run these commands from the upgraded installation root, after its build:

```bash
node dist/index.js hooks-install --agents claude
node dist/index.js hooks-doctor
```

Use the absolute path to your Codorq installation. `hooks-install` updates `~/.claude/settings.json` and reports the registered commands. `hooks-doctor` checks all supported hook families; inspect the Claude event checks separately if another family is not configured. Confirm that `StopFailure` is configured and its command points to this installation's `scripts/hooks/claude-stop-failure.sh`. A successful configuration check does not prove that a live event executed.

Claude fires `StopFailure` instead of `Stop` when a turn ends with an API error, such as a rate limit or authentication failure. Codorq's handler retires only the matching session's active-turn marker. Without that handler, the marker can keep an idle pane classified as busy and defer normal or lead wakes. The runtime also conservatively reconciles an orphaned marker when the same session's transcript proves that the turn ended; missing or ambiguous evidence keeps the busy guard in place. Installing this hook neither resolves the provider error nor bypasses active work, draft input or permission dialogs.

New Claude sessions load the installed configuration. For an already running session, the operator should open `/hooks` and verify `StopFailure`: current Claude Code normally picks up settings-file edits automatically, but a missed file-watch update requires restarting that Claude session to reload. Finish or checkpoint active work first, resume in the same pane and check in with the existing Codorq identity; do not create a replacement identity or use `/clear` as a hook installer. See the official [StopFailure reference](https://code.claude.com/docs/en/hooks#stopfailure) and [hook reload troubleshooting](https://code.claude.com/docs/en/hooks-guide#hooks-shows-no-hooks-configured).

To disable or tune Claude's `PreCompact` hooks (e.g., if routine `/compact` takes too long):
1. Open `~/.claude/settings.json`.
2. Locate the `"PreCompact"` block under `"hooks"`.
3. Remove the entire `"PreCompact"` block to disable it, or lower the hook's time budget by exporting `CODORQ_PRECOMPACT_TIMEOUT_MS=1000` in your shell before launching Claude.

Codex note:

- Codex uses a notify fallback instead of native SessionStart/SessionEnd hooks.
- `scripts/codex-notify.mjs` now performs first-seen durable startup writes for Codex sessions.
- That first registration reads the selected model from the matching Codex rollout, canonicalizes recognized Sol effort labels, and passes the process-owned tmux pane as `primaryPaneId`. Once live panes are listed, an inherited `TMUX_PANE` is checked against process ancestry and replaced when it belongs to another pane or its old id disappeared after renumbering.
- Launch Codorq Codex panes with `codex --no-daemon`. See [Codex notify and the shared app-server daemon](#codex-notify-and-the-shared-app-server-daemon).
- Auto-registration into a workspace requires:
  `CODORQ_WORKSPACE_ID=<workspace-id>`
  `CODORQ_AGENT_ROLES=<comma-separated-roles>`

### Codex Model Observation

A supported current Codex status footer refreshes model and effort together at the next authenticated check-in or owned title/notify refresh, preserving the existing agent, session and roles. Missing or ambiguous footer evidence is unknown and leaves the last known profile intact; startup environment values are not used as a replacement observation. The observation reads only the bottom visible status rows after global pane ownership validation. Model writes are conditional on the captured session and metadata snapshot, so a concurrent newer observation wins. Successful observations record `metadata.modelSource: codex-native-footer`. The pane title keeps its existing compact format, where medium effort has no suffix. Source fixtures and builds do not establish installed-client behavior.

Helpers:

```bash
npm run dev -- hooks-doctor
npm run dev -- hooks-install
npm run dev -- agent-setup --agent codex
npm run dev -- agent-setup --agent claude
npm run dev -- agent-setup --agent antigravity
```

This is a user-level setup step. Repeat it after an upgrade that changes MCP, hook, skill or family-guidance wiring, or when repairing that configuration. See [Claude hooks after an upgrade](#claude-hooks-after-an-upgrade).

To remove Codorq integration for one family:

```bash
npm run dev -- agent-teardown --agent codex
npm run dev -- agent-teardown --agent claude
npm run dev -- agent-teardown --agent antigravity
```

## Agent Family Availability Policy

Operators can manage the execution availability of agent families (`codex`, `claude`, `antigravity`, `opencode`) both globally and per-workspace.

### Precedence & Effective State

- **Global Policy**: Enables or disables an agent family globally across the installation (`enabled: true | false`). Unconfigured databases default to all families enabled.
- **Workspace Override**: Overrides availability for a specific workspace (`mode: 'inherit' | 'enabled' | 'disabled'`). Defaults to `inherit`.
- **Precedence Rule**: Global `disabled` acts as a hard ceiling. A workspace override of `enabled` **cannot** bypass a global disable without an explicit global operator change.
- **Active Turn Preservation**: Disabling a family does not kill active processes, steal in-progress tasks, or disrupt the active turn. It suppresses subsequent autonomous assignment, dispatch, and wake with reason `agent_family_disabled`.
- **State Separation**: Operator availability policy is strictly distinct from provider capacity suppressions, per-agent pause flags, and transient retry/backoffs.

### CLI Commands

Read configured and effective policy:
```bash
npm run dev -- agent-family-policy-get
npm run dev -- agent-family-policy-get --workspace <workspace-id>
```

Set global policy:
```bash
npm run dev -- agent-family-policy-set --scope global --family claude --enabled false --reason "Scheduled maintenance"
```

Set workspace override:
```bash
npm run dev -- agent-family-policy-set --scope workspace --workspace <workspace-id> --family opencode --mode disabled --reason "Not evaluated for this repo"
```

Reset workspace override to inherit global policy:
```bash
npm run dev -- agent-family-policy-set --scope workspace --workspace <workspace-id> --family opencode --mode inherit
```

## Operator Notifications

The web runtime can emit local operator notifications for task, channel, and human-action events.
Slack is disabled by default and is only used when both the backend and Slack switch are explicitly enabled.

The `macos` backend uses native macOS notification banners. Codorq decides when to emit the notification, but macOS controls how long the banner stays visible and whether it appears in Notification Center. For a durable record, use the Codorq UI/task/channel state, `stdout`, or Slack; do not rely on a transient desktop banner as the only copy.

```bash
# Comma-separated: macos, stdout, terminal-bell, slack. Use "off" to disable.
CODORQ_NOTIFY_BACKENDS="macos,stdout"
CODORQ_NOTIFY_MIN_SEVERITY="medium"
CODORQ_NOTIFY_THROTTLE_MS="60000"

# Required human-action alerts wait for the UI/operator to respond first.
CODORQ_NOTIFY_HUMAN_ACTION_DELAY_MS="60000"
CODORQ_OPERATOR_URL="http://127.0.0.1:8787"

# Slack relay is opt-in.
CODORQ_NOTIFY_SLACK_ENABLED="false"
CODORQ_NOTIFY_SLACK_WEBHOOK_URL=""
CODORQ_NOTIFY_SLACK_CHANNEL=""
CODORQ_NOTIFY_SLACK_DRY_RUN="false"
```

Human-action approvals are shown in the operator UI immediately as typed operator-action records:
permission prompt, approval request, external manual gate, stalled awaiting human input, or lead
handoff request. If one remains unanswered past `CODORQ_NOTIFY_HUMAN_ACTION_DELAY_MS`, Codorq sends one
concise Slack notification with workspace, agent display name, task title when known, redacted request
text, and an `Open Codorq` link when `CODORQ_OPERATOR_URL` is set. Resolving the approval in the UI or
MCP before the delay suppresses the pending push.

Notification state is stored on the approval metadata (`pending`, `sent`, `failed`, `suppressed`, or
`cancelled`) so operators can see whether a delayed push was sent, failed, or skipped because Slack is
disabled. Approval and denial are recorded through the typed backend approval result; terminal input is
only a visibly marked fallback for agent families that do not support typed approval handling.

Privacy notes:
- Slack relay uses incoming webhook payloads and should point only at operator-approved channels.
- Codorq redacts obvious token, API key, and Slack token patterns before notification dispatch, but the
  approval description is still operator-authored text; do not place secrets in approval requests.
- Set `CODORQ_NOTIFY_SLACK_DRY_RUN=true` while validating routing. Dry-run payloads are logged locally
  and are not sent to Slack.

## Codex Startup Environment

Managed launch paths inject `CODORQ_AGENT_ID`, `CODORQ_SESSION_ID`, and `CODORQ_WORKSPACE_ID` before starting Codex and preserve those fields through its tool-shell environment policy. A manual `codex` command may lack all of them, including `TMUX_PANE`; `c` must first recover its pane through the read-only [process-ancestry startup probe](TOOLS_REFERENCE.md#session_start). This does not depend on a particular Codex CLI version. Codex has no native SessionStart hook; notify registration below is fallback recovery.

### Codex notify and the shared app-server daemon

Codex CLI 0.158 can attach its TUI to a shared background `codex app-server --managed-daemon`. The daemon then runs the pane's turns, and it spawns the notify command itself: that process descends from launchd, not from the pane, and inherits the environment of whichever pane first started the daemon (a different `TMUX_PANE`, usually no `CODORQ_*`). No evidence ties such a notify back to its own pane, so Codorq fails closed: it never adopts the inherited pane, registration and context measurement get no pane, and the capture log records `status: "shared_app_server_daemon"` instead of `missing_identity`.

Run every Codorq Codex pane without the daemon: `codex --no-daemon` (it also works before `resume`). Managed launch paths add the flag automatically. Verify process-owned tool-shell ancestry before onboarding. The flag alone does not guarantee a pane binding: an explicit local launch or an existing-thread resume can still have a detached executor. Record the actual client and tool-executor topology and compare a genuinely fresh local conversation before claiming a remedy; preserve existing running work and the daemon.

The first Codex pane has no exception: Codorq's shared `npm run up` process is independent of the Codex app-server. The "Background server has incompatible feature settings" prompt means the new Codex client and the already-running Codex server disagree on shared feature flags. Choose "Run without daemon this time" for this invocation. "Restart with these settings" persists the listed server feature settings and can interrupt other Codex clients; "Cancel" aborts startup. Do not restart the shared daemon to repair one Codorq pane. `--no-daemon` does not itself authenticate MCP or release a conversation owned by another client.

Notify may have registered a new identity before the first check-in. If that check-in returns `unbound_caller`, preserve the identity and follow [Codex hook registration versus MCP binding](TOOLS_REFERENCE.md#codex-hook-registration-versus-mcp-binding). A helper pane miss does not authorize replacement; native scoped escalation resolves denied inspection, while a genuine outside-pane mint refusal stays refused.

The Codex Computer Use wrapper is compatible: with `notify = [".../SkyComputerUseClient", "turn-ended", "--previous-notify", "[node, codex-notify.mjs]"]`, the wrapper runs `codex-notify.mjs` as its direct child with the Codex environment intact, so pane resolution behaves exactly as with a direct notify.

For durable Codex startup registration through the notify path, set:

```bash
CODORQ_WORKSPACE_ID="sample-workspace"
CODORQ_AGENT_ROLES="dev"
# or restrict the session to routine maintenance/upkeep:
CODORQ_AGENT_ROLES="maintenance_dev"
# or restrict the session to documentation work:
CODORQ_AGENT_ROLES="docs_dev"
```

Behavior:
- every notify event refreshes the durable session via `save-session` so terminal linkage stays live
- if workspace and role context are present, notify checks for an existing active agent with the same `sessionId` and runs `agent-register --session <sessionId>` only when needed
- the first registration uses the rollout model and the process-owned tmux pane when available; once live panes are listed, every restored `TMUX_PANE` must match ancestry even if its old id is absent, and unknown models keep the fallback capability tier
- skipped or failed registration work is retried on later notify events instead of being blocked by a one-time startup sentinel
- an exported `CODORQ_AGENT_ROLES` (or `CODORQ_AGENT_ROLE`) is a restriction: when registration reclaims an existing identity, the exported set replaces that row's roles instead of merging into them (`agent-register --replace-roles`), and the runtime log records `agent-roles-replaced-on-reclaim` with the previous roles. An identity that is live on another session is never reclaimed this way

## Model Capability Tiers

Routing assigns Codex tiers by variant across versions: Sol and Astra 6, Terra 5, Luna 4. Claude variants use Fable and Opus 6, Sonnet 4, and Haiku 3, including recognized Claude picker labels in Antigravity. Versions absent from the capability matrix use the same variant tier. Astra and Fable remain restricted to exceptional use.

An active manual capability row supplies its stored tier. Lookup uses the reported spelling first, then active rows for aliases of the same release. A matching historical stock row uses the current variant tier. Older rows that were edited or differ from shipped rows retain their stored tier. Overrides affect the model tier for the matching row and its aliases while the exceptional-use restriction continues to apply.

## Antigravity Startup Environment

For durable Antigravity startup registration, set:

```bash
CODORQ_WORKSPACE_ID="sample-workspace"
CODORQ_AGENT_ROLES="dev"
CODORQ_AGENT_MODEL="Gemini 3.5 Flash (Medium)"
```

Behavior:
- The family remains `antigravity` even when the selected model name contains `Gemini`.
- The actual selected model choice is preserved when available from `CODORQ_AGENT_MODEL` during session registration.
- If not available at startup, you can pass it manually via `codorq agent-register --model <model>`.
- For a running session, update the model through the Codorq MCP `agent_update` tool with the agent id and new model.
- UI labels and pane titles use this model choice for capability routing and display.

## OpenCode Local Provider Smoke

OpenCode support is optional. The first reproducible local-provider path is OpenCode with Ollama and Qwen3-Coder.

Recommended commands:

```bash
ollama pull qwen3-coder:30b-a3b
ollama launch opencode --model qwen3-coder:30b-a3b
```

Use `family=opencode` in Codorq roster/launch planning and store the model as provider-qualified metadata, for example `ollama/qwen3-coder:30b-a3b`. Prefer 30B/32B-class Qwen3-Coder models where hardware permits. Smaller Qwen3-Coder variants are acceptable only for smoke and should remain lower capability until benchmark evidence exists.

OpenCode configuration lives at `~/.config/opencode/opencode.json`. `ollama launch opencode --config` can create or refresh the Ollama-backed OpenCode configuration without launching a session.

### OpenCode terminal modes and adapter state

The default OpenCode terminal mode is `native-tui`: generated launch commands start the native full-screen `opencode` TUI, and the agent uses Codorq through the MCP server configured in `~/.config/opencode/opencode.json`. This is the supported interactive path. The operator starts the TUI and types `c` or `start codorq`. A native-TUI OpenCode identity is terminal-backed once it holds a live pane binding: automated wakes and lead pushes are typed into the TUI only while its own footer shows the idle state (a running turn, a typed draft, a modal dialog or an unclassifiable screen each refuse with a distinct reason). Without a live binding the identity is headless and attention-only: wakes and pushes are refused with `opencode_native_tui_attention_only` and reach the agent through channel attention instead. The mode is a durable agent-metadata marker, `openCodeTerminalMode`: the linear adapter stamps `linear` at registration and on every status publish, the launch surfaces stamp the mode they launched (clearing stale adapter status when switching to native), and an OpenCode identity without the marker is treated as native. Transport health (`adapterTransportStatus`) is never used as a mode signal. A linear identity registered before this marker existed is attention-only until its adapter restarts.

Set `openCodeMode: "linear"` on a roster entry to opt into the experimental linear adapter instead. It launches a loopback-only `opencode serve`, creates one explicit OpenCode session, and invokes `opencode run --attach <url> --session <id>` for every pasted prompt or automated wake, reloading the same session id after adapter or pane reconnects. The adapter is optional legacy capability for bounded automated runs and is not a release requirement.

OpenCode does not expose calibrated context-window usage, so automatic compact and clear are unsupported for OpenCode in either mode. Only the linear adapter records `contextManagementStatus: "unmanaged"` in its state and on the agent; a native TUI records no context telemetry at all.

The variables below apply only to the linear adapter.

| Variable | Default | Description |
|---|---|---|
| `CODORQ_OPENCODE_STATE_DIR` | `${CODORQ_DIR:-~/.codorq}/opencode-adapter` | Directory for mode `0600` adapter identity/session records. |
| `CODORQ_OPENCODE_BIN` | `opencode` | OpenCode executable used by the adapter; primarily useful for controlled smoke tests. |
| `CODORQ_OPENCODE_TURN_TIMEOUT_MS` | `600000` | Maximum runtime for one attached OpenCode turn before the child receives `SIGTERM` and then `SIGKILL`; the persistent server and session stay alive. |
| `CODORQ_OPENCODE_KILL_GRACE_MS` | `5000` | Grace period between terminating a timed-out child and force-killing it. |
| `CODORQ_OPENCODE_STATUS_URL` | `http://127.0.0.1:4173/api/workspaces/agents/update` | Local Codorq endpoint that receives adapter timeout/failure and recovery status. Set to `off` only for isolated tests. |
| `CODORQ_OPENCODE_STATUS_TIMEOUT_MS` | `2000` | Deadline for the best-effort adapter-to-runtime status handoff. |
| `CODORQ_RUNTIME_ROOT` | current Codorq process directory | Override used when generated launch commands locate `scripts/opencode-terminal-adapter.mjs`. |

The linear adapter reads input while a turn is active. Specific operator/task instructions take priority over queued generic wakes, and repeated `c`, `wake:auto`, or `codorq-wake:` lines collapse instead of growing an unbounded FIFO. The state record keeps identity fields separately from `transportStatus`, queue/coalescing counters, the last turn, and the last failure. A timeout or failed child marks the Codorq agent transport-blocked and non-dispatchable; the next successful queued prompt restores it to ready without changing `openCodeSessionId`. Provider credentials, `OPENCODE_SERVER_PASSWORD`, and authorization headers are inherited in memory only and are never written to this record.


## Skill Sync

Codorq keeps canonical deployable skills in `templates/skills/`.
Each supported client also needs those skills copied into its own user-level skill directory.
Do not rely on a repo-local `.agents/skills` mirror for normal usage.

Sync all active families:

```bash
npm run dev -- skills-sync --agents codex,claude,antigravity
```

Sync one family only:

```bash
npm run dev -- skills-sync --agents antigravity
```

Check whether a sync is actually needed, and in which direction, before running it:

```bash
npm run skills:drift-check
```

This reports per skill per family whether the installed copy is stale (`repo_ahead`, the common case — a sync fixes it), whether the installed copy has content not yet shipped (`install_ahead` — back-port it into `templates/skills/` before syncing, or a sync will overwrite it with no backup), or whether a shipped skill is not installed for a family at all (`missing_install`).

Codex has no pre-turn SessionStart proof: startup, resume and `/new` in an existing bound pane use the verified serving `codex-bootstrap` CLI with the current thread, then its first `workspace_my_work` proof. Notify remains post-turn telemetry. For a stale project CLI or sandbox-denied ancestry inspection, follow [Recovery CLI discovery and ancestry refusals](TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals); it also covers refreshing installed skills. A genuinely fresh process-owned pane uses the same bootstrap with `--roles <requested-roles>` and follows its prepared `agent_register` on the original transport. Require verified registration binding before work; known conversation identities remain recovery cases.

## Capability-Aware Routing

Controls the downward fence that steers low-complexity tasks toward cheaper-tier agents.

| Variable | Default | Description |
|----------|---------|-------------|
| `CODORQ_CAPABILITY_DOWNWARD_FENCE_DELTA` | `2` | Minimum tier gap (`agentTier - taskComplexity`) required to hide a task from a high-tier agent when a cheaper idle agent with a matching role exists. Set to `99` to disable the fence entirely. |

The fence applies to role-driven task discovery (`workspace_my_work.readyForMyRoles`, `workspace_bootstrap.readyForMyRoles`). Direct assignment via `metadata.assignedAgentId` or `metadata.routing.assignedAgentId` always bypasses the fence.

When no lower-tier agent is available, the high-tier agent always sees the task regardless of the delta (no false starvation).

Codorq treats raw model tier as only one part of an agent's practical capability. The target scoring model keeps these signals separate:

- `modelTier`: capability of the selected model.
- `harnessTier`: quality of the agent client or harness, such as Codex, Claude Code, Antigravity, OpenCode, or an explicitly legacy Gemini CLI adapter.
- `effort`: runtime compute or reasoning setting when the client exposes one.
- `roleFit`: small routing adjustment for a specific role or task type.
- `safetyScore`: permission posture and over-eagerness risk. This is not folded blindly into capability.

The default effective-tier formula is:

```text
effectiveTier =
  modelTier * 0.55 +
  harnessTier * 0.30 +
  effort * 0.10 +
  roleFit * 0.05
```

The result is clamped to the 1-6 tier scale and retained alongside the raw component scores for auditability. Capability and safety are intentionally separate: a strong permissive agent can still require human approval for dangerous operations, and release-blocking QA should prefer both high reasoning capability and conservative permissions/test discipline.

Seeded tiers are Codorq defaults and provisional local calibrations, not provider benchmark ranks. Startup backfill adds missing rows without resetting local overrides or retired entries. See the dated [14 November 2026 catalog evidence](../research/MODEL_CATALOG_2026-11-14.md) for supported identities, calibration and price/quota limits.

The Antigravity picker maps supported CLI IDs and displayed labels onto the [21 November 2026 catalog](../research/MODEL_CATALOG_2026-11-21.md). The catalog records tier, observed or documented effort, and Google AI quota group. Presence retains the reported model and records recognized effort separately. The database and scheduler honor active exact-model rows first. Startup adds missing picker defaults with quota notes and preserves legacy and operator-edited rows, including retired rows. Claude `claude-haiku-5-5` adds a provisional tier 3 bounded-work lane. Sonnet 5.5 remains tier 4 and Opus 5.5 tier 6.

Codex rows cover the picker by exact ID: `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, and `gpt-5.5`. `gpt-6.1-sol` is tier 6; displayed forms such as `GPT-6.1-Sol medium` canonicalize to that key while effort remains separate. GPT-6.2 Sol and GPT-6.2 Astra are provisional tier 6 defaults. The same rows are added on startup for existing installations, preserving operator overrides. Both support displayed labels with separate effort. GPT-6.2 Sol is available for routine routing, while both Astra releases are reserved for complexity-5 work or explicit lead/operator selection. `gpt-6-sol` (tier 5, complex coding) and `gpt-6-luna` (tier 4, focused efficient work) are provisional operator calibrations; picker order is not treated as a benchmark ranking. Claude `claude-sonnet-5-5` uses operator-selected tier 4 calibration. `gpt-6.1-terra` remains tier 5. Antigravity Argon and Hydrogen default to tier 6 for new or missing rows, per the 22 November 2026 operator calibration. Existing rows keep their stored tier. `GPT-6.1 Terra` and `GPT-6.1-Terra` labels, with any effort including `ultra`, canonicalize to `gpt-6.1-terra` without touching `gpt-5.6-terra`. Argon's CLI id, its `-low`, `-medium` and `-high` variants and the `Gemini 4 Argon` label resolve to the `gemini-4-argon` row, and the presence hook records the effort separately while keeping the reported label. A Codex or Antigravity row an operator adds under an exact reported label takes precedence over the canonical row, in capability lookups and in routing alike. Effort `ultra` is scored as `ultracode`. The old misspelled row `gpt-5.6-lun` is retired on startup, and an operator tier or note set on it is carried onto `gpt-5.6-luna` when that row is first added.

Claude Opus 5.5 is seeded at tier 6 under both live spellings, `claude-opus-5-5` and `claude-opus-5-5[1m]`. Unlike Claude Fable and GPT-6 Astra it is not exceptional-use: it follows the general routing rule below, so it takes routine work only when no cheaper capable agent is idle.

Capability lookup first honors an active exact reported-model row, then existing family aliases and normalized spellings (supported provider prefix, trailing context suffix and date suffix). If no row matches, an explicit model line can use the highest active tier of that line: Claude Opus/Fable/Sonnet/Haiku and Codex GPT Sol/Terra/Luna/Astra. Only numeric releases match; unlisted mini/flash/spark/preview variants and unknown lines retain the fallback tier. Exact operator overrides still win. This rule also applies to older unlisted numeric releases; it does not infer a release chronology. Fable remains exceptional-use after normalization. Model tier and the existing weighted harness/effort routing score remain separate.

Role-ready routing picks among eligible agents (role, separation of duties, live binding, quota, pause and family policy already applied) by capability and cost. An agent whose tier is at least the task complexity beats one below it, and among capable agents the lowest tier wins, because tier tracks cost. A more expensive capable agent is the fallback when every cheaper one is busy, unbound or otherwise ineligible. No path routes a stage to an agent whose tier is below the task complexity: not scheduler wakes, not the dispatcher, not a direct `task_update` assignment, and not a claim into `in_progress`, `review_in_progress` or `qa_in_progress`. When no capable agent is eligible the task waits, and its dispatch decision records `capability_below_task_complexity` for each refused agent; a refused claim or assignment fails with the same reason. A `task_update` is checked against the higher of the stored and the requested complexity, so the call that claims, assigns or signs off cannot lower its own floor. A lane pin or assignment is routine routing and does not bypass the floor. The one exception is `metadata.capabilityFloorOverride: { agentId, authorizedBy, reason }`, which lets exactly the named agent claim and execute the stage, for example a mechanical run of an approved test plan. It never covers the final sign-off on a P0 or `security`-tagged task: the agent that moves such a task to `done` must meet the floor on its own, so a qualified QA agent signs off after the named agent's run. A `qa_result_add` with outcome `pass` meets the same floor as the `qa_in_progress` claim, override included; any agent may record a `fail`. Only the workspace lead or an operator may write it, from an MCP session bound by `agent_register` or `session_start`: the writer is that verified session's agent, never the `actorAgentId` or `agent` the call names, and `authorizedBy` must equal it. Other paths cannot write it. Human actors are not tiered.

The exceptional-use fence applies before this ordering. It reserves Astra, Fable, Antigravity Gemini 4 Neon and Carbon, Orchestrator (Neon), Orchestrator (Carbon), and Orchestrator without a named planner for complexity-5 tasks or explicit lead/operator selection. Gemini 4 Hydrogen, Gemini 4 Argon, and Orchestrator (Argon) follow ordinary routing. An operator can designate a reviewer in the Cockpit agent role editor for specific PR-review aspects in their workspace. The grant is reusable across PRs. The reviewer must still hold the reviewer role, and other workspaces and development or QA stages stay fenced. The inspectors and `workspace_idle_report` show the effective authorization and its source.

To enable operator control, generate a random token with at least 32 bytes of entropy in an operator-controlled secret manager. Keep the token there and configure only its hexadecimal SHA-256 digest as `CODORQ_OPERATOR_TOKEN_HASH` in the Cockpit server's startup environment. Enter the original token in the Cockpit to unlock the operator session. The server starts with operator control unconfigured when the digest is absent or invalid. It does not print a token or accept a plaintext token from the server environment. Managed terminal launches omit the operator environment settings.

`POST /api/operator/agents/pr-review-authorization` requires a verified operator session or the original token. Revoking with `aspects: null` atomically clears both the agent grant and any matching legacy workspace-policy entry for that agent. Ordinary workspace and agent updates preserve the current authorization. A workspace upsert cannot set the legacy policy. Dropping the reviewer role removes the agent grant and makes the agent ineligible until it holds that role again.

Lowering `complexity` on P0 or `security` tasks, or removing their last P0/security marker, requires a verified workspace lead/operator MCP session or the local operator UI. Claimed `actorAgentId`, `agent: "human"`, pins and unverified CLI writes grant no authority. Ordinary edits remain available; authorized reductions are recorded in task events. The task event includes `capabilityFloorAuthorization.authority` identifying the verified agent or `operator:web`; this value is generated by the server.

On startup, an existing database gains any of these rows it lacks. A row that already exists keeps its tier, status and notes, so operator edits survive upgrades.

## Suggested Operational Settings

For normal shared usage (Postgres-first):

```bash
CODORQ_DIR="$HOME/.codorq" CODORQ_NAMESPACE="work" CODORQ_HUMAN_NAME="HUMAN" CODORQ_DB_ENGINE="postgres" CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" CODORQ_EVENTS_ENABLED="true" npm run up
```

For shared usage with semantic search enabled:

```bash
CODORQ_DIR="$HOME/.codorq" CODORQ_NAMESPACE="work" CODORQ_DB_ENGINE="postgres" CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" CODORQ_EVENTS_ENABLED="true" CODORQ_SEMANTIC_ENABLED="true" CODORQ_SEMANTIC_PROVIDER="ollama" CODORQ_SEMANTIC_MODEL="nomic-embed-text" CODORQ_SEMANTIC_DIMS="384" npm run mcp:http
```

Task worktree retirement requires `metadata.worktreePath` to record the exact task tree. The tree must belong to the workspace primary repository (the same common Git directory), be registered there, and satisfy the existing owner, candidate, clean-tree and process checks. Missing binding or a foreign clone refuses cleanup even when branch and commit match. The binding is checked again after the retiring receipt.

When removal is unsafe or a consumer still needs a delivered task source, the current verified workspace lead may record `deliveryReceipt.cleanup.state: "retained"` instead. The source remains present: `retained` grants no move, removal or provider-change authority. Approval requires the exact original task/source-evidence path and accepted source identity, a concrete `reason`, the recorded source owner's `ownerAgentId`, and a `nextAction` naming the cleanup action or trigger. An original standalone clone recorded only in its source evidence, with no top-level `metadata.worktreePath`, also qualifies when it has its own `.git` at that exact path and every evidence path names it; its approval and close must come from the transport-bound lead. Without the top-level path, a linked worktree also qualifies when it is registered in a real standalone clone laid out for the source owner (not the workspace checkout) and its `.git` file and that clone's `worktrees/<name>/gitdir` name each other. A clean standalone clone whose HEAD now holds another tested or done task's QA-accepted branch and commit, recorded at the same path, still retains this task's source while the accepted branch points exactly at the accepted commit; HEAD is never moved. Other linked worktrees and shared custody still need both records. The source and follow-up remain visible in the delivery plan and release report after closure. All candidate, review, QA, current-target integration, push/CI and explicit install/operator/deploy/package gates still apply; retirement checks and `no_worktree` rules are unchanged.

### Codex notify without terminal ownership evidence

A Codex notify running under the shared app-server daemon cannot prove which terminal pane owns
its thread. The notifier must not register a new identity or restart channel presence without a
verified pane, even when inherited environment variables name roles or another pane. Startup can
reuse an already-active matching thread identity; otherwise it reports `registration_skipped` with
`shared_app_server_daemon` or `missing_pane_evidence`. `presence_skipped` makes the refusal visible.
Post-turn thread telemetry remains available for an existing runtime-confirmed live binding and
renews no agent/session/binding liveness. Re-onboard from the owning pane using `c` and its existing
identity; daemon ancestry or an inherited thread id is not permission to mint another identity.

Scheduler wake recovery is scoped to the task assignment that received the wake. An abandoned wake is terminal and performs no further task writes or assignment removal. Recovery checks the current owner, stage and recorded assignment generation; older wakes cannot clear a later review or QA assignment. A successful scheduler write advances the in-memory graph row version for subsequent same-cycle assignment, while stale concurrent writers still lose the status/version compare-and-swap. Release holds, separation of duties and the single Enter recovery limit remain in force.


Manual context reset reminders: a written checkpoint acknowledges the request, not the reset. An `awaiting_operator` `/clear` or `/compact` cycle remains in the Cockpit operator action inbox and workspace lifecycle checks with the named agent, pane, requested action, latest measured usage (including its sample timestamp) and request age. Terminal output and ordinary check-ins do not dismiss it, and assigned work and normal wakes continue. The runtime posts operator reminders to the workspace Instructions feed and configured notification backends using `contextPolicy.cooldownMinutes` (default 20 minutes; reminders have a one-minute minimum even when directive cooldown is zero). Reminder timing and hard-threshold escalation are stored on the same cycle and survive restarts. Fresh calibrated usage at `hardPct` raises operator attention immediately after acknowledgement; stale measurements never prove a reset or a new hard escalation. No repeated checkpoint, duplicate cycle or advisory slash-command injection is required. In **Admin → Context policy → Open lifecycle cycles**, complete only after verifying the actual reset, use Retire for an explicit dismissal, or Retry for a new request. Verified reset receipts, explicit disposition, identity replacement or disabled family policy stop reminders. Acknowledged manual requests no longer expire automatically after 24 hours. Automatic mode still uses the existing checkpoint-gated capability allowlist.


### Deliberate review and QA exceptions

No global setting softens automatic SoD routing. Use the task-detail exception action or the [verified task-stage tool contract](TOOLS_REFERENCE.md#explicit-task-stage-sod-exception) to authorize one named actor for the queued stage and candidate. The reason and runtime issuer stay visible; candidate changes, rework or revocation require fresh authorization. This does not change identity, capability, pause/drain, state or evidence settings.

Scoped operator holds stop new work during draining and pause continuation once settled. Runtime, managed Group and workspace holds compose, including family selection; ending one leaves other controls in force. Agents must respect the durable hold state. Use Cockpit or Admin/Workspace Control to review and change holds. See [Operator holds](USER_MANUAL.md#operator-holds).

Drain counts use each non-archived workspace's canonical namespace-bound task list. Runtime holds retain coverage across namespaces; archived workspaces and orphan, standalone or wrongly namespaced lists do not keep them draining. Idle, paused and draining workspaces still count owned in-flight work. Runtime and group holds remain operator-only; a lead may set or end only its own workspace hold.
## Automatic agent names

The ordered installation-wide pool is persisted at `$CODORQ_DIR/agent-names.json` (by default `~/.codorq/agent-names.json`). Edit it through **Admin → Runtime config → Automatic agent names**, preview the order, then **Save names**. **Reset name list** restores the default list in the editor; save to apply it. The defaults are alpha, beta, gamma, delta, epsilon, zeta, eta, theta and iota.

```json
{ "agentNames": ["sage", "willow", "cedar"] }
```

Use 1–128 unique names, each starting with an English letter and containing only English letters or digits, with at most 32 characters. Outer spaces are trimmed and names are stored in lowercase. Empty names, duplicates ignoring case, spaces within a name, hyphens, punctuation, Unicode and terminal control characters are rejected; `lead` is reserved for explicit lead naming. These single-token restrictions preserve the existing terminal-title and spoken-suffix collision contract. Numeric suffixes remain the exhaustion fallback, so bare numbers cannot be pool entries.

Every new automatic registration reads this file, including registrations handled by other runtime services. Changes take effect without a restart. A workspace allocates the first available configured name and reserves each spoken suffix across all agent families, including existing Greek and explicit names. If all configured names are reserved, numeric suffixes start at the greater of 10 and pool size plus one, skipping reserved numbers. Names can be reused only when the existing lifecycle reservation allows it.

Existing agents are not renamed. Explicit labels and sticky resume/reclaim names survive replacement or reordering of the pool, including names no longer in it. Backend IDs, task ownership, conversation lineage and trusted pane binding do not change. A historical numeric-to-Greek display fallback remains the legacy default mapping, rather than interpreting an old ordinal through a new pool. New stored callsigns carry a literal-label marker, so numeric and custom labels read back unchanged.

The UI saves a complete validated file by atomic replacement. Invalid combined config requests apply no fields; a failed name-file save applies no accompanying runtime settings. If an externally edited file is malformed or unreadable, registration uses the default pool with existing collision reservations, and Admin reports the configuration error. Repair the file or save a valid list. This file configures names only; it does not add a scheduler timing file or change model-matrix configuration.

### Optional WezTerm workspace window titles

Native window titles require the opt-in formatter in the [WezTerm setup guide](WEZTERM_WINDOW_TITLES.md). Agent pane labels and workspace tab labels remain separate. The read-only `scripts/wezterm-title-setup.mjs` helper prints a configuration recipe; it does not activate it or edit user files. Preserve the first existing `format-window-title` handler by composing `format(tab)` into it. Validate native title bars and Window menus separately from source/build checks.


## Family onboarding deployment gate

Fresh `agent_register` returns a runtime session and authenticates its original MCP transport. Missing pane evidence remains `needs_rebind`: run `node <serving-runtime>/dist/index.js terminal-evidence` in the client tool shell, then `session_start` on that same transport with the returned runtime `sessionId` and process-owned `primaryPaneId`. This read-only CLI ignores inherited pane hints and never uses the focused pane. A shared tool process outside the pane is refused. Reconnected identities require an in-pane single-use proof; public IDs, stale session errors and empty queues never authorize a replacement registration.

`npm run check:onboarding` verifies deterministic startup, explicit roles/model, binding, authenticated check-in, warm resume and negative ownership cases for Codex, Claude, Antigravity and OpenCode. It does not verify installed clients. After building the exact candidate, `CODORQ_ONBOARDING_REPORT=/absolute/report.json npm run check:deployment` additionally requires the installed-client report described in [Preflight Smoke Matrix](PREFLIGHT_SMOKE_MATRIX.md). Recipient packaging runs this gate even with `--skip-build`. Missing, failed or unavailable clients remain explicit deployment gates; no all-family PASS is inferred from fixture or frontend checks. Human/system identities are non-client administrative families.

Antigravity native hooks resolve the project from documented `workspacePaths` consistent with the process-proven agy client's cwd, or from that client's cwd when workspace paths are absent. The hook's config-directory cwd and shell `PWD` do not select a workspace. Conflicting, ambiguous or unreadable process/project evidence refuses startup before registration; the path must resolve to an existing Codorq workspace. Numeric `invocationNum: 0` remains the only startup-context path. Later invocations retain native conversation continuity and the existing pane owner. Sanitized `antigravity_native_hook` receipts in the capture log (and hook stderr) record owner/project resolution, child stages, exit/timeout and emitted context/proof flags, using hashes for scope and omitting payload, proof tokens and raw child output. A new conversation in the same agy client and pane that the pane's previous conversation recorded registers as a rotation, like a Claude `/clear`: `agent-register` names the pane and keeps the identity only after proving the pane still runs the incumbent session's process. A restarted client is not a rotation. A failed presence stage records a fixed `reason` in its receipt stage (for example `registration_refused_live_identity`, `provider_process_unverified` or `unclassified`), never child text, and the start refusal says a presence failure does not disable Codorq MCP: a connected client keeps using its tools and follows any identity or transport refusal they return. A receipt that emitted context is not an authenticated check-in or installed-client PASS; activation and genuine owner-native invocation 0/1/2 evidence remain separate gates.

Antigravity native hook wiring uses the documented named `~/.gemini/config/hooks.json` format: `PreInvocation` bootstraps from `conversationId`/`modelName` and injects own identity/proof as JSON `injectSteps` only when the documented zero-indexed `invocationNum` is numeric `0`. Later invocations and missing or invalid counters use the turn-activity path without replaying startup context; `PostInvocation` and `Stop` also update turn activity. `Stop` does not unregister the client. The verified agy ancestor PID owns presence cleanup. `SessionStart`, `SessionEnd` and precompression are not established by the documented hook contract and remain separate installed-client checks. `hooks-install` backs up and removes only obsolete Codorq Antigravity commands from MCP config, retaining user hooks and MCP fields. [Vendor hook contract](https://antigravity.google/docs/hooks).
## Conversation attachment storage

Captured raster copies live in `conversation-attachments/` beneath `CODORQ_DIR`, with opaque file names and message-scoped metadata. Limits are eight images per message, 8 MiB each and 40 million pixels. Inline PNG/JPEG/GIF data must come from structured native image blocks. Structured local references are restricted to transcript sibling `attachments/` or `images/` directories, or the process user temp directory with an exact `codex-clipboard-*` raster basename; symlink and traversal paths are refused. Prose and XML paths alone grant no read authority. Replay preserves attachment IDs; deletion and retention remove matching blobs, and maintenance removes old orphan blobs after a grace period. Stored raster bytes are not OCR-redacted. See [Workspace Conversation](USER_MANUAL.md#workspace-conversation).

### Capture family support

Codex uses Responses-style `input_image` blocks containing inline raster data or validated local references. Claude uses `image` blocks with base64 `source` data; image-only and mixed text/image user arrays qualify, while tool results, sidechains, metadata turns and automated wakes are excluded. Antigravity hooks currently select the Claude-shaped reader, so images work only when their supplied transcript actually has that supported structure; a different native format remains unsupported. OpenCode has no conversation-capture hook adapter here. URL-only sources, Files API IDs and WebP are unavailable in every family. Stored attachments stay associated with historical messages when the lead changes. The Claude block format follows [Anthropic's image content contract](https://platform.claude.com/docs/en/build-with-claude/vision); this format contract does not establish the installed Claude CLI's transcript shape.

### Identity continuity after a tmux server restart

Keep the existing agent identity and use process-backed proof minting from its actual pane. The native provider conversation ID can differ from the canonical runtime session ID; `session_start.nativeSessionId` records that mapping, and recovery preserves the runtime ID and authorized roles. A native ID is never a credential or a substitute for caller ancestry. Unrecorded session changes still require the existing operator takeover procedure.

A retained `dead-pane` session can support recovery after its old lifetime is proven ended. A missing legacy terminal-binding session link can be resolved only from the exact canonical incumbent, source pane, local machine/socket and proven ended lifetime; a concrete mismatched link remains refused, and adoption rechecks before writing the recovered binding. Ignoring a reservation from an earlier server requires a matching recorded machine and socket, a definitely dead recorded process, and timestamps preceding the verified current server start. Current foreign owners and different machines or sockets remain refused. `pane_reservation_unverifiable` means a legacy reservation lacks provenance: preserve it and have the operator establish its origin and ended lifetime. Do not guess an identity, register a duplicate, edit production database rows, or treat a reused numeric pane ID as ownership proof. Installed/native recovery remains a separate validation gate.

Every real fixture command must use `env -u TMUX -u TMUX_PANE tmux -S <explicit-unique-owned-socket>`. `TMUX_TMPDIR` alone does not isolate an inherited `TMUX`. Before cleanup verify the exact socket, server PID and complete session inventory; prefer deleting only the exact owned fixture session, and stop if ownership is uncertain or any foreign session exists. Leave the default and shared tmux servers alone.

### Provider process provenance

Terminal registration and session renewal verify the owning provider executable and reject an explicit native resume/session ID that conflicts with the recorded conversation. A generic Node process, a provider name in another program's arguments, a focused pane, or recycled pane/PID coordinates do not establish ownership. Native and canonical runtime session IDs remain distinct. After `/clear`, a CLI may retain its original resume ID in its process arguments; the runtime retains that observed startup alias only within the same verified PID and process start time. Caller metadata cannot supply this alias, and it cannot authorize a different process lifetime.

An unavailable process inspection refuses unverified binding or renewal; it does not prove death or authorize cleanup. A heartbeat cannot rebind a changed process lifetime. On a positive provider/session mismatch the presence helper stops itself without unregistering or signalling the live client; recover through the supported own-pane proof flow instead of creating a replacement identity.

### Verified capture, lifecycle and availability

Codex compact directives use a bounded checkpoint nudge with the exact contextLifecycleCycleId and contextLifecycleAction; the loaded Codorq skill supplies the complete capture_checkpoint and memory_post_status contract. Verify perAgentCheckpoint written and lifecycle ready before any runtime/operator reset. A composer-budget refusal writes no text or submit key, stays pending with its diagnostic outcome, and retries the same cycle no more than once every 30 seconds. Delivery does not acknowledge a checkpoint or prove a reset. Replaced sessions retire their old cycles; explicit verified native compaction reconciles only the matching cycle and fences old usage before fresh threshold warnings. Source and isolated fixture checks remain separate from installed-client acceptance.

Automatic Codex context relief supports `/compact` only after a written checkpoint acknowledges the exact lifecycle cycle, session and pane. At a verified completed-contribution boundary, automatic Codex workers use compact at `boundaryClearPct`; leads use `leadSoftPct` / `hardPct`, and OpenCode uses `softPct` / `hardPct` for compact. With unfinished contributions or incomplete task visibility, ordinary compact is deferred below `waitingCompactPct` (default 80%, Claude 50%); at or above it compact is requested even below `softPct`, subject to the other guards. The hard-threshold decision path remains separate. Advisory mode never drives a command. Codex `/clear` starts a fresh chat and stays unsupported for automatic execution until guarded identity continuity exists. Fresh policy, calibrated usage and recipient evidence are rechecked before writing. The driver also reads the bound Codex process’s current rollout immediately before paste and each Enter. An open native turn, including mid-turn automatic compaction, defers input even when the composer looks idle. Missing or ambiguous turn evidence defers input. An explicit matching native compaction boundary can complete the acknowledged cycle before any command is sent. Busy panes, drafts and native dialogs still refuse delivery. A prewrite refusal may retry the same cycle; any attempted write is one-use and awaits explicit native compaction evidence, even when submission is uncertain. Existing manual cycles require explicit disposition; changing policy never reuses their checkpoint acknowledgement. Source support does not establish installed-client acceptance.

A checkpointed automatic Codex compact takes precedence over routine task dispatch and check-ins to the same current binding. Task assignments and the work queue remain available. A deferred explicit check-in is coalesced in the running scheduler and retried at the same binding after disposition, subject to the normal busy and draft guards. An exact native boundary can complete the ready cycle before a command is sent. The runtime prioritizes usage renewal for ready cycles. The Codex family supplies the command. A fresh calibrated usage event from the current binding determines threshold eligibility across model and context-window changes. Sustained inability to prove command authority or completion records the cause and asks the lead to resolve the exact cycle. Retry offers a fresh cycle with a fresh baseline. Manual operator delivery and context recovery retain their existing controls.


Codorq can refresh the registered Codex model and reasoning effort from the latest complete turn in the primary rollout held open by the bound process. This can recover a missing model or a model switch even when the runtime session key differs from the native thread ID. An ambiguous rollout or changed process leaves the last known profile in place. Automatic Codex compact uses verified current context usage and the acknowledged checkpoint. A missing or changed model, reasoning effort, or context window does not require a replacement checkpoint. A verified sample below the threshold can retire an unnecessary cycle. Completion still requires an observed native boundary or an explicit operator disposition.

Native Claude Stop conversation capture verifies the hook process against the existing live client, stable binding and workspace before storing turns. A resumed native session can retain the original runtime identity when its client session flag and transcript metadata agree; missing or conflicting process evidence refuses capture without registering, rebinding or refreshing a heartbeat. Stop keeps the bounded capture attached until verification completes (default five seconds); timeout remains best effort. Sanitized `conversation_capture` receipts distinguish start, stored, refused and timed-out outcomes using scope hashes and counts, without transcript prose, paths or proof tokens. Each capture pass reads at most one 8 MiB window. When a pass reports more unread transcript data, the hook runs further passes one at a time within the same budget, up to four in total, and starts a pass only while at least one second of the budget remains. A run that ends with data still unread records `capture_stored_more_pending` (or `capture_no_progress` when a pass read nothing) instead of `capture_stored`, and the next response continues from the stored checkpoint. Capture still runs only when the agent finishes a response, so the view can trail a long turn until it ends. A “Not recording” state means no verified capture reached the view; inspect the lead’s Stop hook and session attribution, then complete a normal lead turn. Installed-hook configuration alone is not evidence that capture ran, and source tests do not establish installed/native acceptance.

Native Antigravity conversation capture reads the camelCase `transcriptPath` that the native hook receives, and only when it is that conversation's own `brain/<conversationId>/.system_generated/logs/transcript.jsonl`. Any other path refuses with `capture_source_session_mismatch`; a payload without the field records `transcript_missing`. Antigravity writes one native step per line, not Claude-shaped entries. The operator row is the `<USER_REQUEST>` text of an explicit `USER_INPUT` step, and the agent row is the `content` of a `PLANNER_RESPONSE`. Metadata blocks, tool calls, thinking, tool output and system steps are never stored, and the same exact-wake no-change filter applies within the conversation. Attribution stays with the process-owned identity that presence recorded for the conversation. Source tests do not establish installed-client acceptance.

Conversation capture is one operator setting for every agent in every workspace that uses the same Codorq data directory. It is stored in `<dataDir>/conversation-capture.json` (`CODORQ_DIR`, default `~/.codorq`), so the runtime and the agents must share the same `CODORQ_DIR`. Change it in Admin › Runtime Config; saving needs operator authority. It is on by default, and a missing file means on. Capture runs locally after each response and never calls a language model, so it uses no model tokens: it costs one Node child per pass, transcript reads, database writes, attachment copies and disk space. Tokens are spent only if stored conversation text is later put into an agent context, which Codorq does not do on its own. When it is off, the capture hook stops after reading the hook input and before any identity, transcript, database, cursor or attachment work, and records a `disabled` receipt with reason `capture_disabled`; the `conversation-capture` command refuses the same way before opening the database (`--stats-only`, which stores nothing, still works). A setting file that cannot be read pauses capture with reason `capture_setting_invalid`, and the conversation view and Admin show it as a distinct error until the setting is saved again. Turning capture off deletes nothing: stored history stays readable and normal retention still applies. A change applies from the next response, with no restart. Turning capture back on continues each transcript from where it was last read, so conversation from while it was off may still appear, subject to retention.

Routine Codex wakes recheck the native idle, empty composer immediately before pasting and the intact owned prompt before Enter. A wrapped Working status or current interrupt footer remains busy. Concatenated routine wake text is refused without clearing or submitting it; matching a runtime marker does not grant ownership. Late Enter-only recovery still requires the same binding, session and native process plus unchanged input and current work eligibility.

Terminal availability and heartbeat freshness are separate observations. The binding API reports `availability` and `checkedAt`; the agent roster includes `terminalBinding.availability` and `availabilityCheckedAt`. A `verified` observation requires the same active runtime session, stable pane, live bound process and no competing ownership claim. A stale heartbeat with verified availability appears as “client alive; heartbeat stale” and does not alone expire a reassignment candidate. Dead, replaced, missing or conflicting evidence remains unavailable or unverified; a fresh heartbeat alone grants no availability proof. Normal backend assignment and delivery authorization still apply.

Binding freshness remains ten seconds. The silent keepalive checks bindings aged at least sixty seconds on the default 120-second idle scheduler tick, so stale freshness between ticks is expected. Keepalive refreshes liveness without a model prompt and never consumes a pending wake acknowledgment. It is not genuine agent work or native-hook onboarding evidence.


### Standalone review routing

`ready` with reviewer-only roles is a stage/role mismatch, even after workflow approval
or release. Use the [standalone read-only review path](../agents/ROLE_GUIDES.md#standalone-read-only-reviews) to route existing work
through the lead-authorized `ready_for_review` handoff; role changes and direct pins
do not bypass planning, release or separation-of-duties gates.

## Task progress evidence and stall warnings

The workspace metadata `execution.inProgressEvidenceWindowMs` (or the existing
`inProgressEvidenceWindowSeconds` alias) controls task evidence freshness, default 90 seconds.
It is a request-for-evidence window, not a deadline for completing a code read and not proof
of inactivity. `staleInProgress` means task-linked evidence is overdue; it does not by itself
mean the agent stalled. The existing timer and lead attention stay enabled.

The queue summary and task watchdog share the same current observation. Recent task evidence
or already-observed visible agent work yields `active_working`; visible work suppresses
stale queue flags and task alerts. Observation does not write a synthetic task ping or prove
completion. A passive session/agent heartbeat or a live binding never counts as task progress.
Without fresh evidence, progress is `silent_in_progress` (unknown or older evidence), or
`alive_no_task_evidence` when only a live binding is known. Missing observations/bindings
alone never establish a stall. A `stalled` warning requires no live binding, a current observation of no visible work or an ended
agent status, and a gap in task evidence of at least 10 minutes or the configured evidence
window, whichever is longer. It does not establish continuous observed inactivity. This is an inspection
warning, not permission to interrupt, reassign or cancel without checking current ownership.

Use a task-linked `task_activity_ping` during a long code read when no other task write occurs.
Unknown progress warrants inspection and a request for evidence. Automatic recovery remains
disabled; this policy adds no native parser, pane capture, timer or terminal action.

## Bootstrap setup configuration

`npm run setup` serves a separate local guide, independent of the normal runtime.
`CODORQ_SETUP_PORT` selects its loopback port (default: an available ephemeral port).
`CODORQ_DIR` selects its private data directory (default: `~/.codorq`). Its existing
ancestors must be directories without symlink traversal; the data directory must
be owned by the current user with mode 0700. Setup may create that single missing
leaf after successful preflight, but never silently hardens existing paths.

The worker reads `CODORQ_PG_HOST`, `CODORQ_PG_PORT`, `CODORQ_PG_USER`,
`CODORQ_PG_PASSWORD`, `CODORQ_PG_DATABASE`, `CODORQ_PG_SCHEMA`, `CODORQ_PG_SSL`,
`CODORQ_PG_SSL_REJECT_UNAUTHORIZED` and `CODORQ_PG_FTS_CONFIG`. Defaults match the
runtime: loopback, port 5432, database `codorq`, schema `public`, SSL enabled and
certificate verification enabled. `CODORQ_PG_URL` may supply a PostgreSQL URL
without query parameters or fragments; use the discrete variables for SSL options.
Database/schema identifiers must be simple PostgreSQL identifiers, at most 63
characters. A non-public schema must already exist and grant usage/create access.

Creating an absent database requires CREATEDB or equivalent rights. A single
connection holds the database-target advisory lock in `postgres` (or `template1`
when the target is `postgres`) through initialization and version recording. Do
not point the guide at a target whose ownership is uncertain. All installations
sharing a target must use this same maintenance-database convention.

A fixed `setup-attempt-<nonsecret-target-hash>.json` journal uses mode 0600 inside
that private data directory. The fixed `codorq_setup_attempt_v1` table correlates
its nonce with the target; the nonce is not an authorization credential. Journals
contain no password or connection URL. Setup leaves journals/markers in place to
verify retries; there is no cleanup/adoption command. Foreign state is preserved.

Selected client setup uses only `agent-setup` against the package root and the
fixed MCP endpoint `http://127.0.0.1:8787/mcp`. Existing client settings may be updated
and backed up by that command. Unselected families are not inspected/configured.
There is no automatic OS package install, client launch or runtime restart.

A reparented task inherits its workflow from the terminal ancestor in the same workspace and namespace. Intermediate parents are followed with a bounded cycle check, and explicit summary references must agree with that ancestor. Missing, foreign or cyclic ancestry returns no inherited workflow; the child's obsolete standalone state is not reused. Valid reparenting removes only an empty initial delivery/planning row; authored workflow metadata, briefs, starter content and approved or released states remain stored as historical child evidence and do not control inherited reads. Workflow start, approve, release and direct state upserts must address the root explicitly: a parented task is refused before any command writes, rather than returning its ancestor after writing the child. A current workspace lead can update workflow governance on an actively owned task while carrying unchanged metadata from supported workflow commands. This does not authorize changes to the claim owner, evidence, routing, holds or other operational fields, or bypass stage and separation-of-duties checks.

### Pending context-cycle authority

Pending lifecycle cycles keep their original issuance mode, threshold, timestamp and identity when retried. Current policy controls when a directive is requested; it does not rewrite that historical authority. Runtime reset wording and execution require both the issued and current modes to be automatic and the family/action to be allowlisted. Manual or missing issuance authority stays operator-driven after automation is enabled; a later advisory policy also restricts an automatic-issued request. Checkpoint acknowledgement uses the same rule. Disabling a family retains its existing retirement behavior. A fresh issuance requires the supported operator/lead retry or resolution path, rather than silently upgrading an old cycle. This conservative reconciliation does not change composer-size refusal, busy/input protection or critical-pressure boundary selection.


### Bounded Codex checkpoint directives

The runtime first uses the full lifecycle directive. After a proven no-write composer-budget refusal, a short `codorq-compact: @selector` or `codorq-clear: @selector` is available only to a verified Codex session that explicitly loaded and acknowledged the current protocol through `context_directive_protocol`. Read that exact selector/action to obtain the full cycle UUID, issued authority and checkpoint instructions. Public IDs, installed skill files and version labels do not establish a loaded contract. Missing or stale receipts/envelopes, or a still-too-small composer, mean no write. Input, busy-pane, identity, checkpoint-ready and reset-ownership gates still apply; no pane resize or budget increase. See [Context Directive Protocol](../agents/CONTEXT_DIRECTIVE_PROTOCOL.md).

There is no global or file-based opt-in. Offers expire after 5 minutes and acknowledged receipts after 15 minutes; new offers replace earlier receipts. A changed native chat, transport or binding and verified reset require a fresh contract load/ACK. Existing family policy remains authoritative. Expired/revoked rows remain inert audit records; this change adds no cleanup job or retention setting.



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
