# Claude CLI terminal verbosity

Use Claude Code's **Concise** output style to shorten its responses while preserving
the configured reasoning effort. Select it under **Output style** in `/config`, or
set `"outputStyle": "Concise"` in Claude Code's settings if your client offers that
style. See [Getting Started](GETTING_STARTED.md#concise-output-optional).

Claude's **Verbose output** toggle and `--verbose` affect the displayed transcript.
The `effortLevel` setting and `--effort` control reasoning effort. Use
`claude --help` and `/config` to check the controls available in your installed client.

## Keep Codorq context small

- Use `c` for a routine check-in. The Codorq skill uses `workspace_my_work` for the
  current assignment and continuation. Request a full task or a narrow channel read
  when its details are needed.
- Keep stable decisions and handoffs in Codorq. Link to source or evidence instead of
  pasting a long transcript or repeating an instruction already recorded there.
- Retain the Codorq hooks on panes used for managed dispatch, binding, and continuation.
  Use `node dist/index.js hooks-doctor` to inspect the installed hook configuration.
  Headless invocations that skip hooks do not exercise this managed workflow.

## Pre-compact hook output

Codorq's installed Claude PreCompact hook checks its inbox in silent maintenance mode,
then runs a bounded maintenance flush. It defaults to `CODORQ_CHANNEL_INBOX_SILENT=true`,
`CODORQ_PRECOMPACT_DEBOUNCE_MS=15000`, and `CODORQ_PRECOMPACT_TIMEOUT_MS=4000`.
See [Hooks and maintenance](CONFIGURATION.md#hooks-and-maintenance) for runtime capture settings.

When Codorq requests compact or clear, the agent reads its Codorq skill and writes
the checkpoint for the exact cycle. Verify the written checkpoint and lifecycle
`ready` state before following the applicable runtime or manual operator policy.
See [Lifecycle prompt is pasted but not submitted](TMUX_OPERATOR_CHEATSHEET.md#lifecycle-prompt-is-pasted-but-not-submitted)
for a pending composer.
