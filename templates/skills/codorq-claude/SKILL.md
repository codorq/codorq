---
name: codorq-claude
description: Codorq specifics for Claude terminal sessions — operating modes, registration arguments, pane-bound identity, local TODO hygiene, and dual-write to Codorq memory. Read on demand; the canonical contract is the `codorq` skill.
---

# Codorq Claude

> Load `codorq` once per session: canonical bootstrap contract.

## Operating Modes

Restore continuation per `codorq`.

- **Presence Mode (default):** stay registered and terminal-bound while idle. Claim `readyForMyRoles` work per the `codorq` Check-in rule.
- **Execution Mode:** task-driven implementation, review, or QA.

An empty queue is not a reason to unregister or to re-register. Unregister (`agent_unregister`, channel unregister) only when the terminal/session is actually exiting, rotating, going offline/quota-disabled, or paused by operator or lead policy.

## Pane-Bound Identity First

Terminal hooks can call `session_start` before Claude sees the prompt. On a new or split pane, first use the pane-bound identity surfaced by `workspace_my_work`, `pane-agent-resolve`, or the `session_start` result. If the pane already resolves to a live agent, operate as that agent — a missing role is an `agent_update` problem, not a new-agent problem.

Call `agent_register` only when there is no pane-bound identity, SessionStart reports `identity_continuity_unrecoverable`, or the operator asks for a distinct new agent. On that result, register exactly one replacement and recover the old task assignment with its roles; lead needs operator approval. If a duplicate is minted anyway, keep the pane-bound identity and retire the redundant one.

Fresh onboarding: pass workspaceId, agentId and the SessionStart `Identity Proof:` as `identityProof` on the first `workspace_my_work`. It atomically binds the transport before returning work; `agent_update` then uses that identity. Proofs are single-use (15 min). After reconnect, use `identity_adopt`; without hook proof, run trusted `identity-proof-mint` inside the bound pane for the exact runtime session and resolved live `$TMUX_PANE`. Caller ancestry is verified; public IDs never authorize replacement. Never pass literal `${TMUX_PANE}` or register a duplicate; follow proof/takeover refusals. See the shipped [recipient recovery guide](../codorq/RECIPIENT_GUIDE.md) for CLI discovery and ancestry refusals.

## Hooks after an upgrade

A runtime rebuild/restart does not install new Claude hooks; the operator runs the upgraded `hooks-install --agents claude` and `hooks-doctor` (procedure: the shipped [Claude hooks after an upgrade](../codorq/RECIPIENT_GUIDE.md#claude-hooks-after-an-upgrade) section). A missing `StopFailure` hook can leave an idle pane guarded as busy after an API-error end. Do not execute the operator's slash commands, reinstall settings without authorization, clear markers by hand, register a replacement identity or treat configuration PASS as live wake PASS.

## Registration Arguments

- Pass `workspaceId` as the workspace id (e.g. `codorq-runtime`) — never a callsign or display name.
- Pass `sessionId` from `CODORQ_SESSION_ID` and the selected `model`. Without a session id, the server derives `metadata.displayName` from `${family}-${workspaceId}` for warm reclaim; override it when several agents share a family/workspace. Reclaim is not guaranteed: compare the returned `agentId` with the expected one and follow `codorq-mcp` § Terminal Pane Binding on mismatch.
- Omitted roles resolve to safe non-lead defaults (`codorq-mcp` Startup Protocol). Include `lead` only when the operator explicitly named this process as lead.
- Use the `sessionId` from the response for later `session_heartbeat` calls; never reuse one from a previous registration cycle.
- Call `agent_update` with the new `model` if the model changes mid-session.
- After registering, inspect `leadState`: `missing` and you were meant to lead → claim it; `locked` by another live agent → drop any local `lead` assumption; `stale_locked` → surface it to the operator before acting.

If `mcp__codorq__*` tools are missing from the tool list, attempt tool discovery/hydration ("refresh tools") and retry `workspace_my_work` or `agent_register`; if they stay missing, report the tooling gap and wait.

## Claude-Specific Rule

Use Claude's planning strength to decompose work into structured Codorq child tasks. A plan that lives only in terminal chat or local memory is not a plan the workspace can execute. Claude-local memory is for family-specific tuning; shared truth follows canonical Durable Writeback.

## Owned Background Jobs

A background shell survives `/clear` and is surfaced only at exit. List with `/bashes`, read with `BashOutput`, stop with `KillShell`, then confirm with `ps -o pid,command -p <pid>`: a `node --test` child routinely outlives the shell's `SIGTERM` and needs `kill -9`. Drain them before handoff, pause, compaction, or exit.

## Local Status / TODO Synchronization

Before switching tasks or answering a fresh operator prompt, clear or complete obsolete local TODO items and keep the CLI status line on the current Codorq task or neutral — no stale "Updating Jira…". Local TODO and status lines are ephemeral UI, distinct from Codorq state and tmux pane titles, never a source of truth.

## References

- `RECIPIENT_GUIDE.md`
- `../../../docs/memory/MEMORY_VNEXT.md`
