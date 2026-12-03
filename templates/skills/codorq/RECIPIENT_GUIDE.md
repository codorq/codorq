# Recipient recovery guide

This guide accompanies the Codorq family skills in a release archive. Use the connected MCP tools
and the serving Codorq CLI; a repository checkout, focused terminal, public agent id, or copied
session label does not prove that a pane or transport belongs to an agent.

## Bootstrap and reconnect

In a pane that already belongs to a Codorq agent, type `c` and use the returned
`workspace_my_work` queue. After startup, compaction, or any inconsistency, request a full queue
with `cursor: "full"`. Keep using the pane-bound identity. Do not register a replacement just
because an environment variable, hook row, or MCP transport is missing.

Drain `workspace_my_work.inbox` while `hasMore` with `cursor: nextCursor`. Read full bodies and act on or durably disposition each item before passing the processed `nextCursor` as `acknowledgeCursor`. `channelAttention` is only a prioritized sample. Paging, receipts, reconnects and `cursor: "full"` do not acknowledge unread messages; an empty scan-truncated page can still require continuation. Stored-time ordering is preserved, with numeric database IDs resolving equal-time database notices. Canonical nonnegative file positions are required; a malformed cursor does not consume or acknowledge messages.

For Codex startup or resume, run the serving `codex-bootstrap --workspace <id>` in the agent's own
pane, then call `workspace_my_work` with its returned `nextCall.arguments`. A genuinely new,
process-owned pane can use `codex-bootstrap --roles <roles>` and follow the returned registration
steps on the original MCP transport. For a fresh Claude hook session, pass its `Identity Proof:`
as `identityProof` on the first `workspace_my_work`; the proof is single-use and expires after 15
minutes. For Antigravity, discover terminal evidence from the serving CLI in the client pane, then
call `session_start` on the original registration transport with the returned session and pane.

For a reconnect, use the trusted in-pane `identity-proof-mint` for the exact runtime session and
live `$TMUX_PANE`, then use the resulting single-use proof with `identity_adopt` (or the exact
proof path supported by the client). Never pass the literal string `${TMUX_PANE}`, invent ids, or
use a public id as authority to bind. A readable ancestry mismatch or a refused recovery is a
stop and report condition; do not retry with a different pane, register a duplicate, or act as a
different identity.

## Codex CLI and notify

Notify is post-turn evidence, not pre-turn proof or thread-only liveness. For a manual Codorq
Codex pane, use `codex --no-daemon`; managed launches add that flag. Prefer the client's
"Run without daemon this time" option. Do not restart the shared app-server or change global
settings for one pane. Codorq's `npm run up` runtime is separate. The flag alone does not prove
pane ownership: on `no_owned_pane`, preserve running work and report the client/thread/tool
ancestry. Do not repeat resume as a recovery bypass.

## Claude hooks after an upgrade

A runtime upgrade does not reinstall Claude hooks. From the new package, the operator runs
`node dist/index.js hooks-install --agents claude` and then
`node dist/index.js hooks-doctor`. A missing `StopFailure` hook can leave an idle pane guarded as
busy after an API-error end. Do not reinstall operator settings or clear hook markers without
authorization. A successful configuration check is not proof of a live wake.

## Antigravity hooks and onboarding

Only numeric `invocationNum: 0` injects startup context. `Stop` does not unregister the client.
A hook receipt is not an authenticated check-in or installed-client pass. For a new pane, complete
`agent_register` and `session_start` on the original transport before using `workspace_my_work`.
For a reconnect, recover the existing pane-bound identity; a missing binding by itself does not
authorize replacement.

## Context directives and acknowledgement

Context management supports `disabled`, `advisory`, and `automatic`; advisory is the default.
For a full `codorq-compact:` or `codorq-clear:` directive, use its full cycle UUID and action in the
same `capture_checkpoint` call that writes the structured checkpoint; also post `memory_post_status`.
Proceed only when the receipt says `perAgentCheckpoint: "written"` and
`contextLifecycle.status: "ready"`. This acknowledges the request, not the reset.

Only if Codex cannot fit the full directive and the runtime supplies a separate `@selector` fallback,
read that fallback's current `context_directive_protocol` offer and acknowledge its exact `challenge`
and `contractDigest`. Offers expire after 5 minutes; acknowledgements last 15 minutes. Use the exact
eight selector characters without `@` to look up the full cycle UUID, action, issued mode, and bound
session/pane. A selector is only a lookup key, never authority, and is not required for an ordinary
full directive.

For bounded composer signals without a cycle UUID (`codorq-compact: context at NN%` or `codorq-compact: checkpoint`, and the corresponding clear signals), use `channel_read` with your workspace and exact own agent topic `workspace/${workspaceId}/agent/${agentId}`. Read the full `context_lifecycle_instruction` message and metadata; require matching recipient, runtime session, binding, action and full cycle UUID. The runtime persists this handoff in channel history before emitting the bounded signal; an internal `messages` session read through `get_context` is a separate store, not channel history. Missing, stale, foreign or ambiguous instructions mean stop and report; never guess a cycle or call lead lifecycle mutators. Use the exact full cycle/action in `capture_checkpoint` and require written/ready. Retrieval does not grant reset authority. Ordinary full directives require no lookup; negotiated `@selector` signals keep their existing protocol.

Do not run `/compact` or `/clear` yourself. Automatic reset requires automatic policy at issuance
and current automatic policy at execution, plus an allowlisted family/action command. Advisory-issued
cycles remain operator-owned if policy changes later. Codex automatic `/compact` and Claude
`/compact` and `/clear` are currently allowlisted; Codex automatic `/clear` is not. In other modes,
or when a receipt or fallback offer is stale, mismatched, or ambiguous, wait for the operator and
report the refusal.

A verified clear boundary requires every contributed task to be `done` or `cancelled`, a durable latest handoff and no open findings. Review/QA handoffs, `tested`, blocked and held work remain unfinished; reassignment does not erase earlier contributors. Incomplete task visibility or stale session-bound usage defers clear. For any agent with unfinished contributions or incomplete task visibility, ordinary automatic compact is deferred below the configurable waiting-task compact threshold (`waitingCompactPct`, default 80%, Claude 50%); at or above it, compact is requested even below `softPct`, subject to the other policy gates. The configured hard-threshold decision path remains separate. At a verified completed-contribution boundary, leads use `leadSoftPct` / `hardPct` and OpenCode uses `softPct` / `hardPct` for compact, rather than boundary clear. Other workers use `boundaryClearPct`; automatic Codex uses compact because automatic clear is unsupported. Lead clear requires an explicit operator choice. A written checkpoint and exact cycle acknowledgement remain required for ordinary lifecycle commands; neither proves a reset.

## Task review and delivery

Keep implementation, review, and QA attribution distinct. A QA failure moves to `qa_failed`.
A passing Git task moves to `tested`; the lead owns integration and `done` closure. Only an
explicitly `non_git` task with an accepted same-task result can move directly to `done`. Do not
skip review or QA, and do not mark Git work `done` from the QA step.

## Held QA claim release

Only the transport-bound QA owner of an incomplete `qa_in_progress` task already under `releaseExecution: hold` may use `task_release_held_qa_claim` with `taskId`, `workspaceId`, `expectedVersion` equal to the current `task.updatedAt`, and a non-empty `reason`. Another actor, stale version, wrong scope or missing hold is refused. The operation returns the task to `ready_for_qa`, clears its current QA assignment and retains the hold, prior evidence and results. It records no PASS or FAIL and grants no retry; the lead separately controls lifting the hold.

## Assignment readiness

Role-ready assignment shares a current binding/session observation pass with a 750 ms aggregate deadline, 250 ms per capture, eight target scopes and two logically pending requests. Timeout, unreadable, expired or unobserved scopes defer assignment; eligibility and final delivery guards still apply. A custom synchronous delivery adapter needs an explicit asynchronous capture adapter. These source bounds do not establish measured runtime responsiveness or native process teardown.
