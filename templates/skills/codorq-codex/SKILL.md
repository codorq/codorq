---
name: codorq-codex
description: Codex family rules; read on demand after canonical codorq.
---

# Codorq Codex

> Load `codorq` once per session: canonical bootstrap contract.

## Operating Modes

- **Presence Mode (default):** stay registered and terminal-bound while idle. Claim `readyForMyRoles` work per the `codorq` Check-in rule.

## Session Binding

Codex uses notify/watch-process fallback where native SessionEnd is unavailable. A missing process records `process-lost`; it cannot prove an intentional exit. Explicit end cleanup uses the expected backend session and closes before capture. Heartbeats never reopen terminal lifetimes; verified bootstrap/resume can reclaim the identity.

Restore continuation per `codorq`.

Notify is post-turn: no pre-turn proof or thread-only liveness. Startup/resume/`/new` in a bound pane: serving `codex-bootstrap --workspace <id>` in your own pane → first `workspace_my_work` with `nextCall.arguments`. Fresh process-owned pane: serving bootstrap `--roles <requested-roles>` → returned `agent_register` on the original MCP transport → require verified `boundPane` without warning/needs_rebind → `workspace_my_work`. A recorded conversation, launch identity hint, or unreplaced pane owner blocks fresh registration; races require recovery. Existing mint verifies process-owned pane and current `CODEX_THREAD_ID`, not stale launch hints. Denied ancestry permits scoped native approval for the same command and one retry; readable mismatch stops. Never spoof IDs/PIDs, save proofs or register duplicates. Manual MCP: proven top-level `primaryPaneId` or same-transport `session_start` (else `agent_not_live`). Missing rows need exact same-session/same-live-pane continuity; unrelated sessions need approved takeover. Only `identity_continuity_unrecoverable` permits replacement; lead needs approval. See the [recipient recovery guide](../codorq/RECIPIENT_GUIDE.md).

## Pane-Bound Identity First

Before registration, follow [Pane-Bound Identity First](../codorq/RECIPIENT_GUIDE.md): missing env does not imply an unbound pane. Probe ancestry; never guess focus or substitute an unrelated thread. Managed launches inject identity; session_start validates PID.

Before registration, check `workspace_my_work` (`tmuxPaneId`: `$TMUX_PANE`), `pane-agent-resolve`, or prior `session_start`. On `pane_identity_conflict` use `authoritativeAgentId`, never the thread-id identity. Missing roles need `agent_update`. Fresh verified unbound pane: `agent_register` → `session_start` → `workspace_my_work`.

Register only if no pane-bound identity exists, mint returns `identity_continuity_unrecoverable`, or operator requests a distinct agent. Retire any duplicate; keep the pane-bound identity.

## Hook-Registered Identity, Unbound MCP

Notify/resolver rows do not bind MCP; `unbound_caller` permits no registration. A helper miss is not a mint refusal. Existing-session reconnect: serving `identity-proof-mint --help`, own-pane mint → `identity_adopt` → `workspace_my_work` (`cursor: "full"`) before role/model changes. Report exact refusals; see `RECIPIENT_GUIDE.md` for recovery and ancestry steps.

Every manual Codorq pane, first or resume: `codex --no-daemon` (managed launch adds it). Prefer "Run without daemon this time"; do not restart the shared app-server/global settings for one pane. Codorq's `npm run up` is separate. The flag is not proof: explicit-flag launches and resumes can still yield detached executors. On readable `no_owned_pane`, record client/thread/tool ancestry and compare a truly fresh launch while preserving running work; never repeat resume or register as a bypass. No MCP/takeover authority follows; see the shipped [Codex setup and recovery guide](../codorq/RECIPIENT_GUIDE.md#codex-cli-and-notify).

## Explicit Check-in Intent

A `c` naming workspace or roles in any language is startup data: apply it to the pane-bound identity with `agent_update`, never a second `agent_register`, then run `workspace_my_work` in the same turn. Never reply with repository research or operator setup steps.

## Registration Arguments

- Pass `workspaceId`, selected `model` (`gpt-6.1-sol`) and `sessionId` from `CODORQ_SESSION_ID` if set. Sol and GPT-6.1 Terra labels (`GPT-6.1-Sol medium`, `GPT-6.1 Terra ultra`) store canonical keys separate from effort; unknown models gain no Sol or Terra tier.
- Without `CODORQ_SESSION_ID`, default `metadata.displayName` is `${family}-${workspaceId}`; override for multiple Codex agents. Compare returned/expected `agentId`; on mismatch follow `codorq-mcp` Terminal Pane Binding.
- Omitted roles resolve to safe non-lead defaults (`codorq-mcp` Startup Protocol).
- Call `agent_update` with the new `model` if the model changes mid-session.

If the Codorq MCP tools (`mcp__codorq__*`) are initially missing, hydrate tools, then retry `workspace_my_work` or `agent_register`; if they stay missing, report the tooling problem and stop.

## No Shell Liveness Markers

Use MCP `workspace_my_work`, `session_start`, `session_heartbeat` or `task_activity_ping` for liveness, never shell markers or broad process kills. Leads follow the delta-first `codorq-lead` Lead Sweep; `cursor: "full"` after startup/compaction.

## Owned Background Jobs

Automatic Codex supports checkpoint-gated `/compact`, also at task boundaries. `/clear` starts a fresh chat and is not automatic. Acknowledge the exact cycle after a written checkpoint; let the runtime act at idle. Advisory never drives commands; submission is not reset proof.

Codex keeps no job list: a command backgrounded with `&` or `nohup` is recoverable only by the pid you recorded at start. Drain it by that pid before handoff, pause, compaction, or exit.

Bounded signals: `channel_read` own `context_lifecycle_instruction`; match session, never guess. See [steps](../codorq/RECIPIENT_GUIDE.md).

## Local Status / TODO Synchronization

Before task switches/new prompts, clear or complete obsolete TODOs; set CLI status to the current task or neutral. Both are ephemeral.

## References

- `RECIPIENT_GUIDE.md`
