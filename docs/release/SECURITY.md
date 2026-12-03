# Security

Codorq is intended for one trusted OS user on localhost.
It has no application authentication or authorization. Anyone who can reach its ports can
access collaboration data and operator controls. Do not expose it to a public network,
reverse proxy, shared team, or untrusted local account.

Keep the runtime bound to loopback. An unsafe-bind override is not a security mechanism.
Local browser request checks do not authenticate users or non-browser clients. Agent identity
checks keep one agent from acting as another; they do not authenticate people.

Tasks, memory, conversation history, logs, and backups may contain sensitive project data.
Never store secrets in collaboration records. Review diagnostics before sharing them.
Keep your PostgreSQL 16+ database (required for runtime; SQLite is for tests and one-way import only) and data directory private, and protect backups. Supported 1.0 execution families are Claude Code, Codex (`codex --no-daemon`), and Antigravity (`agy`); OpenCode is experimental and unverified.

Codorq 1.0 security fixes are handled on the active 1.x development line. Once the public GitHub repository and private vulnerability reporting are enabled, report suspected vulnerabilities there (`Security` → `Report a vulnerability`). Do not publish exploit details or secrets in public issues or shared diagnostics.
