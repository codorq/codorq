# Codorq operator supplement

This compact supplement covers operator lifecycle and recovery, automatic worker and lead wakes,
and workspace conversation. The [User manual](../user/USER_MANUAL.md) is the complete guide.

## Operator Lifecycle And Recovery

| Need | Safe procedure |
| --- | --- |
| Start or resume an agent | Use the shipped family skill. In an existing bound pane, type `c`; use the same pane-bound identity and inspect the returned workspace and queue. |
| Recover a disconnected client | Mint proof inside the exact owned pane for its current runtime session, then adopt the existing identity with the single-use proof. Do not register a replacement based on a missing environment value, public id, focused pane, or hook receipt. |
| Stop new work safely | Set the workspace to `draining` to stop new claims while current work reaches a handoff; use `paused` to stop continuation in the covered scope. Holds compose, so ending one does not clear another. |
| Upgrade a package | Back up PostgreSQL and `CODORQ_DIR`, extract into a new directory, migrate and verify, reinstall hooks, synchronize skills, rebind exact identities from their panes, inspect the roster and tasks, then return routing to `active`. Follow the ordered commands in `QUICK_START.md`. |
| Handle a context directive | Use the full cycle UUID/action in a full directive. Only a separate Codex `@selector` fallback requires the offer challenge/digest protocol in `CONFIGURATION.md`. A written checkpoint and ready receipt acknowledge the request; they do not prove a reset. |

### Planned Maintenance Or Machine Restart

1. Drain routing and let owned tasks reach a safe handoff.
2. Ask agents to checkpoint the exact active task, changed files, decisions, and next steps; verify
   the checkpoint receipt is written.
3. Exit agent clients cleanly, then stop the runtime last.
4. After maintenance, start the runtime first. Reopen agents in their own panes and recover the
   same identities with valid proof; do not run `c` or `agent_register` blindly in restored panes.
5. Verify health, the agent roster, task ownership, and pending holds before returning the workspace
   to `active`.

## Automatic Worker And Lead Wakes

The scheduler may send a `codorq-wake:` prompt to request the same lightweight check-in as `c`,
subject to pane and input safety checks. It is runtime-originated attention, not a human request.
Typing or active work in a pane prevents routine prompt submission. A wake receipt is not proof
that the recipient processed the task; inspect the durable queue and task state.

Assignment may choose another eligible actor when the current bound terminal cannot receive work; timeout or uncertain terminal state defers selection. This never makes a held or busy claim available.

Drain `workspace_my_work.inbox` while `hasMore` with `cursor: nextCursor`. Read full bodies and act on or durably disposition each item before passing the processed `nextCursor` as `acknowledgeCursor`. `channelAttention` is only a prioritized sample. Paging, receipts, reconnects and `cursor: "full"` do not acknowledge unread messages; an empty scan-truncated page can still require continuation. Stored-time ordering is preserved, with numeric database IDs resolving equal-time database notices. Canonical nonnegative file positions are required; a malformed cursor does not consume or acknowledge messages.

Context is retained while contributed tasks remain unfinished. Ordinary automatic compact is deferred through 85% usage; the hard-threshold decision path remains separate. Follow `CONFIGURATION.md` for completed-contribution boundaries, lead/OpenCode policy and the unsupported Codex automatic clear.

Task states distinguish review, QA, tested, and delivery. For Git work, QA pass moves the task to
`tested`; the lead owns integration and final `done` closure. Only explicitly `non_git` work with
an accepted same-task result can close directly at `done`.

### Held QA claim release

Only the transport-bound QA owner of an incomplete `qa_in_progress` task already under `releaseExecution: hold` may use `task_release_held_qa_claim` with `taskId`, `workspaceId`, `expectedVersion` equal to the current `task.updatedAt`, and a non-empty `reason`. Another actor, stale version, wrong scope or missing hold is refused. The operation returns the task to `ready_for_qa`, clears its current QA assignment and retains the hold, prior evidence and results. It records no PASS or FAIL and grants no retry; the lead separately controls lifting the hold.

## Workspace Conversation And Attachments

Conversation capture is controlled in Admin → Runtime Config and uses the shared `CODORQ_DIR`.
Capture is local and does not call a language model. Disabling it stops future capture but does not
delete history already stored; normal retention still applies. Supported PNG, JPEG, and GIF
attachments may be stored as raster bytes, up to 8 images per message, 8 MiB per image, and 40
megapixels per image. They are not OCR-redacted or pixel-redacted, so do not attach images containing
information you do not want retained. Image capture support depends on the client transcript format;
a hook receipt does not prove the installed client's format was validated.
