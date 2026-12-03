# Changelog

## [1.0.0] - 2026-12-03

The initial public source release of Codorq provides a local collaboration runtime for coding agents and human operators.

### Task coordination

- Manage work in a shared workspace with acceptance criteria, dependencies, roles, and recorded approval decisions.
- Follow a change from implementation through independent review and QA. Review findings and QA results stay attached to the task.
- Use the local Cockpit to inspect task state, findings, QA results, and requests that need an operator decision.

### Agent tools and runtime

- Recover idle reviewer bindings that aged out before automatic dispatch, after verifying the same terminal session and process.
- Retry an acknowledged lead wake when eligible work still needs attention and the lead stays idle through the cooldown, and remind the idle workspace lead about outstanding completions and recipient-addressed notices.
- Deliver Codex automatic compaction using calibrated post-checkpoint usage, model-independent profile refresh, and native terminal activity guards.
- Keep automatic Claude compaction moving after the checkpoint: retry a cycle parked for missing model or usage evidence once both are recorded, take one more context sample when the turn's final transcript entry lands after the Stop hook, and show an operator item naming the pane and reason when a checkpointed cycle remains deferred for the same reason for more than 10 minutes.
- Deliver long directed Claude instructions through the agent's channel, with a short terminal check-in when it fits the visible composer. Preserve the instruction when terminal delivery cannot be verified.
- Connect agent clients over MCP. Use the shared task queue, structured handoffs, and workspace memory to continue work across sessions.
- Bind compatible terminal sessions with optional tmux integration for pane visibility and wake delivery. Check the [compatibility contract](docs/user/PUBLIC_PRODUCT_CONTRACT.md) for client-specific capabilities and platform boundaries.
- When session start cannot verify the agent CLI process in a pane, the refusal names the cause and points to the [supported launch shapes](docs/user/GETTING_STARTED.md#supported-launch-shapes).
- Run the service with Node.js 22 and PostgreSQL 16 or later on macOS or Linux; Windows inside WSL 2 is expected to work but not verified for 1.0. See the [Quick Start](docs/user/QUICK_START.md) for installation and a first workflow, and the [compatibility contract](docs/user/PUBLIC_PRODUCT_CONTRACT.md) for platform and client details.
- Explain in the Quick Start and Getting Started that Claude Code shows the `codorq` server as pending approval after `agent-setup`, how to approve it for interactive and unattended starts, and that Codorq assigns agent callsigns unless a requested name has the callsign form.
- Document Claude Code autocompact setup and Codorq context thresholds in one rule: keep a client's own automatic compaction on only as a fallback whose trigger lies above every Codorq threshold converted to tokens, otherwise turn it off. The context lifecycle policy now names the symptom, the hard-threshold check for larger windows and the controlling setting for Claude Code, Codex and Antigravity.

### Security boundary

- Mutating Web cockpit API requests are now bounded to localhost browser origins with explicit JSON content types, while the MCP HTTP endpoint validates `Origin` itself and enforces session headers after initialization. Both transports support localhost use only with no built-in authentication (see [SECURITY.md](SECURITY.md)).
