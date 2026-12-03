---
name: Bug Report
about: Report a reproducible bug in the Codorq runtime, CLI, MCP server, or Cockpit UI
title: "[bug]: "
labels: bug
---

## Before Filing
Check [Known Issues](https://github.com/codorq/codorq/blob/main/SUPPORT.md#known-issues) first (including the manual `/compact` when idle workaround for deferred automatic compaction in Codex and Claude Code).

## Summary
A clear description of what failed.

## Steps to Reproduce
1.
2.
3.

## Expected Behavior
What should have happened.

## Actual Behavior
What actually happened, including exact error messages or exit codes.

## Environment
- OS (macOS / Linux / Windows WSL 2):
- Node.js version (`node -v`):
- PostgreSQL version:
- Agent CLI name and version (if applicable):
- tmux version (if used):
- Codorq commit or archive version:

## Diagnostics
Paste redacted output of `node dist/index.js diagnostics` (remove any secrets or private paths).
