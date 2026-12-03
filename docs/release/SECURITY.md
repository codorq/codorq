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
Keep your database and data directory private, and protect backups.

Codorq 1.0 security fixes are handled on the active 1.x development line. Report suspected
vulnerabilities through the repository's GitHub private vulnerability reporting. Do not publish
exploit details or secrets in public issues or shared diagnostics.
