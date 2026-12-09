# Codorq runtime configuration

## Requirements and data

The supported full multi-agent workflow requires Node.js 22.x, npm 10 or newer, and PostgreSQL
16 or newer. On Windows 10/11, use WSL 2 for the complete operator path and run Codorq, tmux,
PostgreSQL, and agent CLIs in the same WSL distribution. Native Windows checks are limited
development evidence; native terminal binding and planned-restart recovery are not supported.

`CODORQ_PG_URL` selects PostgreSQL. Set `CODORQ_PG_SSL=false` only for a self-managed local
database that does not use TLS. `CODORQ_DIR` selects local runtime state and defaults to
`~/.codorq`; keep the same directory when upgrading. Do not put credentials in task text, channel
messages, or logs.

## PostgreSQL connection settings

PostgreSQL is the runtime database. `CODORQ_DB_ENGINE` defaults to `postgres`; SQLite is limited to
automated tests and historical import. Prefer `CODORQ_PG_URL`; when set, it takes precedence over
the split connection variables below.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODORQ_PG_URL` | unset | Full PostgreSQL connection URL. |
| `CODORQ_PG_HOST` | `127.0.0.1` | Host when no URL is set. |
| `CODORQ_PG_PORT` | `5432` | Port when no URL is set. |
| `CODORQ_PG_USER` | unset | Database user for split settings. |
| `CODORQ_PG_PASSWORD` | unset | Password for split settings. Keep it in the environment or a secret manager. |
| `CODORQ_PG_DATABASE` | `codorq` | Database name when no URL is set. |
| `CODORQ_PG_SCHEMA` | unset | Optional schema. |
| `CODORQ_PG_SSL` | `true` | TLS. Set `false` only for a trusted self-managed local database without TLS. |
| `CODORQ_PG_SSL_REJECT_UNAUTHORIZED` | `true` | Validate the server certificate when TLS is enabled. |
| `CODORQ_PG_FTS_CONFIG` | `simple` | PostgreSQL full-text search configuration. |
| `CODORQ_NAMESPACE` | `work` | Default workspace namespace. |

Codorq reads settings from the environment of the process that starts it; it does not load `.env`
files automatically. The Windows operator workflow runs the runtime inside WSL 2, so set
these variables in that WSL shell rather than only in a Windows PowerShell session.

Each command, including workspace CLI commands such as `workspace-upsert`, reads these values from
its own shell. A running runtime does not pass them on. Export the same `CODORQ_PG_*` values in
every shell. A shell without them uses verified TLS to `127.0.0.1:5432/codorq`. This explains a
self-signed certificate error from a CLI command when `up` works.

When `CODORQ_PG_URL` has an `sslmode` or `sslrootcert` parameter, the URL decides TLS, and
`CODORQ_PG_SSL` and `CODORQ_PG_SSL_REJECT_UNAUTHORIZED` are ignored. For a server with a private CA,
use `sslmode=verify-full&sslrootcert=/path/to/ca.pem`. The libpq TLS variables `PGSSLMODE` and
`PGSSLROOTCERT` do not configure the runtime or CLI commands. `PGUSER` and `PGPASSWORD` still apply
when neither `CODORQ_PG_USER`/`CODORQ_PG_PASSWORD` nor `CODORQ_PG_URL` supplies a user name or
password.

## Channel socket and short paths

The default Unix channel socket is `${CODORQ_DIR}/codorq-channel.sock`. On macOS, Unix-domain socket
paths are limited to 103 bytes; a long home or state path can exceed that limit. For a shorter
private socket path, create a user-owned directory with mode `0700`, and give the same socket path to
the runtime environment and `npm run up`:

```bash
install -d -m 700 "$HOME/.c"
export CODORQ_CHANNEL_SOCKET="$HOME/.c/channel.sock"
npm run up -- --socket "$CODORQ_CHANNEL_SOCKET"
```

Keep `CODORQ_CHANNEL_SOCKET` and `--socket` aligned so MCP channel tools and hook helpers reach the
active runtime. Do not use a world-writable temporary directory for a private socket.

## Codex CLI and notify

Notify runs after a Codex turn; it is not pre-turn proof and a conversation id alone does not
establish pane liveness. Start a manual Codorq Codex pane with `codex --no-daemon`. Managed
launches add the flag. This avoids using the shared Codex app-server for that pane; it does not
replace Codorq's separate `npm run up` runtime and does not itself prove pane ownership. Do not
restart shared app-server settings to recover one pane. Follow the shipped
`templates/skills/codorq/RECIPIENT_GUIDE.md` for bootstrap and reconnect procedures.

## Agent roles at launch

For Claude Code, set roles on the launch command: `CODORQ_AGENT_ROLES=lead,dev claude` or
`CODORQ_AGENT_ROLES=dev,reviewer,qa claude`. A prefix applies to that one launch; an exported
`CODORQ_AGENT_ROLES` applies to every later launch from the same shell. The SessionStart hook
registers with exactly that set, and when it reclaims the pane's existing identity the set replaces
the stored roles instead of adding to them. For Codex, name the roles in the first check-in, for
example `c as dev,reviewer`; Codex reads `CODORQ_AGENT_ROLES` only through its notify path, together
with `CODORQ_WORKSPACE_ID`. Roles never prove identity: `lead` does not claim the workspace lead
(that still takes `workspace_claim_lead`) and does not let a pane take over another agent's identity
or session.

## Claude hooks after an upgrade

Hook configuration lives outside the archive. From the upgraded package, run
`node dist/index.js hooks-install --agents claude`, then
`node dist/index.js hooks-doctor`. A missing `StopFailure` hook can leave an idle pane guarded as
busy after an API-error end. This check verifies wiring, not live wake delivery.

## Antigravity hooks and family onboarding

The Antigravity hook injects startup context only when numeric `invocationNum` is `0`; `Stop` does
not unregister the client. A hook receipt is not an authenticated check-in. Confirm actual pane
binding with the identity workflow in the shipped recipient guide before using the workspace.

## Context lifecycle policy

Context lifecycle is selected per workspace and may be overridden per agent family:
`disabled`, `advisory`, or `automatic`. The default is `advisory`. The current defaults are a soft
threshold of 60%, a hard threshold of 90%, a 20-minute directive cooldown, and a 45% boundary
clear threshold. Advisory requests a checkpoint and waits for the operator; automatic may run an
allowlisted family reset only after the exact directive protocol and checkpoint gates pass.

A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred through 85% usage; above 85%, the configured thresholds and other policy gates still apply. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset.

For a full `codorq-compact:` or `codorq-clear:` directive, use its full cycle UUID and action in the
same `capture_checkpoint` call that writes the structured checkpoint, and post the memory status.
Require `perAgentCheckpoint: "written"` and `contextLifecycle.status: "ready"`; this acknowledges
the request and does not prove a reset occurred.

Only if Codex cannot fit the full directive and the runtime supplies a separate `@selector` fallback,
read that fallback's current offer and acknowledge its exact challenge and contract digest with
`context_directive_protocol`. Use the exact eight selector characters without `@` to look up and
verify the full cycle UUID, action, issued mode, and bound session. The selector is only a lookup key;
it is not required for ordinary full directives and never authorizes a reset by itself.

A runtime-driven reset requires that the cycle was issued under automatic policy, the current family
policy is still automatic at execution, and the family/action command is allowlisted. An advisory-
issued cycle remains operator-owned if policy changes later. Current command support includes Codex
automatic `/compact` and Claude `/compact` and `/clear`; Codex automatic `/clear` is unsupported.
Never run `/compact` or `/clear` yourself in response to a runtime directive. If policy or a receipt
is stale, mismatched, or ambiguous, wait for the operator and report the refusal.

## Scheduler timing controls

Unset values keep these defaults. Wake floors and the pending expiry accept integers from 0 through 86,400,000
milliseconds; the backoff multiplier accepts 1 through 1,000. Invalid values stop startup.

| Environment variable | Default | Purpose |
| --- | ---: | --- |
| `CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS` | 120,000 ms | Minimum interval between routine lead wake submissions. |
| `CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS` | 240,000 ms | Minimum interval between routine worker wake submissions. |
| `CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER` | 30 | Maximum multiplier applied to the lead wake cooldown after repeated no-op outcomes. |
| `CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS` | 1,200,000 ms | Time a routine lead wake may stay unacknowledged before it is redelivered once; a redelivery that also expires raises one high-severity operator notification. `0` disables. |
| `CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS` | 30,000 ms | Base lead wake cooldown. |
| `CODORQ_SCHEDULER_LEAD_ACTIVITY_WINDOW_MS` | 120,000 ms | Recent lead activity window used to avoid interrupting active work. |

### Assignment readiness

Role-ready assignment shares a current binding/session observation pass with a 750 ms aggregate deadline, 250 ms per capture, eight target scopes and two logically pending requests. Timeout, unreadable, expired or unobserved scopes defer assignment; eligibility and final delivery guards still apply. A custom synchronous delivery adapter needs an explicit asynchronous capture adapter. These source bounds do not establish measured runtime responsiveness or native process teardown.

Conversation capture settings are in Admin → Runtime Config. Capture is local and stores supported
PNG, JPEG, and GIF attachments (up to 8 per message, 8 MiB and 40 megapixels each) without OCR or
pixel redaction; disabling capture does not erase previously stored history. See
`USER_MANUAL.md#workspace-conversation-and-attachments` for the retention and privacy boundary.
