---
name: codorq-antigravity
description: Codorq specifics for Antigravity terminal sessions — manual session binding, registration arguments, pane-bound identity, recovery guardrails, and response-size safety. Read on demand; the canonical contract is the `codorq` skill.
---

# Codorq Antigravity

> Load `codorq` once per session: canonical bootstrap contract.

## Operating Modes

Restore continuation per `codorq`.

- **Presence Mode (default):** stay registered and terminal-bound while idle. Claim `readyForMyRoles` work per the `codorq` Check-in rule.
- **Execution Mode:** task-driven implementation, review, or QA.

Unregister only when the terminal/session is actually exiting, rotating, going offline/quota-disabled, or paused by operator or lead policy.

## Fresh Registration and Terminal Binding

On a genuinely fresh pane, `agent_register` creates a runtime session and authenticates the original MCP transport even when `CODORQ_SESSION_ID` and pane env are absent. Preserve its returned `agentId`, `sessionId`, explicit model and roles (`c dev/qa` means both roles). Missing terminal evidence remains `needs_rebind` and is not successful terminal onboarding.

Run `node <serving-runtime-root>/dist/index.js terminal-evidence` from your own client tool shell. It discovers a live pane from native process ancestry without relying on inherited env or the focused pane. On success, call `session_start` on the original registration transport with the returned registration `sessionId` and discovered `primaryPaneId`, then `workspace_my_work`. This CLI is read-only discovery, not authority to attach a reconnected transport or another identity.

An existing/reconnected identity still requires `identity-proof-mint` from its own bound pane and exact recorded runtime session, then single-use `identity_adopt` (or proof on `workspace_my_work`). Public IDs never authorize reconnect. If native inspection is denied, use a narrowly scoped inspection retry; if the tool shell belongs to a shared process outside the client pane, stop and report that refusal. Do not guess a pane, register a replacement, mutate another pane or invent session IDs. Never request process/pane removal; stop and report refusals to the lead. See the shipped [recipient recovery guide](../codorq/RECIPIENT_GUIDE.md) for CLI discovery and ancestry refusals.

## Pane-Bound Identity First

A pane may already be bound by an earlier `session_start`. Check for a pane-bound identity via `workspace_my_work`, `pane-agent-resolve`, or a prior `session_start` result before registering, and operate as that agent if one exists — a missing role is an `agent_update` problem, not a new-agent problem. For a fresh pane, "no bound identity" is the normal state: proceed `agent_register` → `session_start` → `workspace_my_work`.

Register only when no pane-bound identity exists, proof minting returns `identity_continuity_unrecoverable`, or the operator asks for a distinct new agent. If a duplicate is minted, keep the pane-bound identity and retire the redundant one.

## Registration Arguments

- Pass the workspace id as `workspaceId`, `model` as a free-form string (e.g. `Gemini 3.5 Flash (Medium)`), and `sessionId` from `CODORQ_SESSION_ID` only as an optional env hint when set (never as proof of ownership or automatic reclamation).
- Gemini 4 Argon spellings (`gemini-4-argon-high`, `Gemini 4 Argon (High)`) resolve to the `gemini-4-argon` capability row; effort stays separate.
- With `CODORQ_SESSION_ID` empty — typical for interactive terminals — use the returned runtime `sessionId`; do not use the MCP transport id or fabricate a conversation id. On warm resume, use the existing pane-bound identity and proof recovery rather than a label-based replacement registration.
- Omitted roles resolve to safe non-lead defaults (`codorq-mcp` Startup Protocol).
- Call `agent_update` with the new `model` if the model changes mid-session.

## Wake / `c`

MCP recovery uses only your execution roles: never add `lead` or call `workspace_claim_lead` on recovery or a routine `c` — lead takeover needs an explicit operator instruction.

1. Call `workspace_my_work` with the current identity. Success keeps it; an idle or empty queue
   never justifies registration.
2. Unbound/refused own identity: run `identity-proof-mint`, then `identity_adopt` when it returns a
   proof. Only explicit `identity_continuity_unrecoverable` permits one `agent_register`, then
   task recovery; lead needs approval; never
   infer replacement authority from `agent_not_live`, expiry, or a missing binding alone.
3. Call `workspace_my_work` again and act only on that queue.

Use exposed `mcp__codorq__*` names exactly. If absent, discover tools and retry; never invent
aliases, use raw database/CLI writes, or claim success. Report identity and queue briefly, without
numbered “CRITICAL INSTRUCTION” acknowledgements.

## Size Safety

Do NOT call `task_graph` on a routine check-in; it is heavy and can exceed output limits. Use `workspace_my_work`, or `task_get(taskId, detail: "compact")` for a single task; `codorq-mcp` Size Safety has the rest.

## Antigravity-Specific Rule

Antigravity prioritizes code evidence and concise technical rationale. Use `save_lesson` for debugging or architectural findings discovered during work.

## Owned Background Jobs

A backgrounded process outlives the turn that started it, with no job list to recover it from: record the pid, and drain it by that pid before handoff, pause, compaction, or exit.

## Local Status / TODO Synchronization

Before switching tasks or answering a fresh operator prompt, clear or complete obsolete local TODO items and keep the CLI status line pointed at the current Codorq task or neutral. The local TODO and status lines are ephemeral UI — never a source of truth.

## Native Hooks

Hook wiring and project resolution: the shipped [Antigravity hook and onboarding guide](../codorq/RECIPIENT_GUIDE.md#antigravity-hooks-and-onboarding). Only numeric `invocationNum: 0` injects startup context; `Stop` does not unregister the client. A hook receipt that emitted context is not an authenticated check-in or installed-client PASS.

## References

- `RECIPIENT_GUIDE.md`
