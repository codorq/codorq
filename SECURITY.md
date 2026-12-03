# Security Policy

## Threat Model

The internal threat model and OWASP gap review (`docs/security/THREAT_MODEL_2026-09-03.md` in the development repository) is kept out of the public export until refreshed; this policy and `docs/user/PUBLIC_PRODUCT_CONTRACT.md` state the current supported deployment boundaries.

## Supported Versions

Codorq 1.0 security fixes are handled on the active 1.x development line.

## Reporting a Vulnerability

Once the public GitHub repository and private vulnerability reporting are enabled, report suspected vulnerabilities there (`https://github.com/codorq/codorq/security/advisories/new`: **Security** → **Report a vulnerability**).

Do not publish suspected vulnerabilities in public issues, discussions, pull requests, task descriptions, Codorq memory, channel messages, or diagnostics bundles.

When reporting, include:

- A clear description of the issue
- A minimal reproduction or affected command/API path
- Expected vs actual behavior
- Impact and affected version or commit when known
- Any relevant logs with secrets removed

The maintainer will triage reports through GitHub private vulnerability reporting and coordinate fixes there. No public disclosure timeline is promised until the issue has been assessed.

## Handling Sensitive Data

Codorq stores local collaboration data such as tasks, memory, channels, QA results, and runtime logs. Treat this data as sensitive in shared environments.

- Do not store secrets in tasks, memory, channels, approval requests, or diagnostics.
- Review diagnostics bundles before sharing them.
- PostgreSQL 16+ is required for runtime state (`CODORQ_DB_ENGINE=postgres`). SQLite is for isolated automated tests (`NODE_ENV=test`) and one-way historical import only, never live runtime use.
- Supported execution families for 1.0 are Claude Code, Codex (`codex --no-daemon`), and Antigravity (`agy`); OpenCode is experimental and unverified.
- Codorq enforces owner-only POSIX modes for its local state: `0700` on `CODORQ_DIR` and runtime-created subdirectories, and `0600` on files and the channel socket. Startup tightens existing paths that are looser and logs each changed path; the sweep is bounded to the directories the runtime owns and never descends into agent worktrees or operator source trees. This is defense in depth for the supported single-user boundary, not multi-user authentication.

## Repository security checks

Install [Gitleaks 8.30.1](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1)
and run `bash scripts/scan-secrets.sh` before committing. This reads staged text
patches from Git's index. With `--since <full-base-sha>` it checks commits after
the given base through HEAD. With `--history` it checks history reachable from
HEAD. Unstaged and untracked files, including local Codorq data, stay outside
these checks. Keep credentials out of Git, including binary files and archives.

The GitHub **Security** workflow scans the PR head's commits against its base on
pull requests and scans reachable history on main pushes and manual runs. It
verifies the pinned Gitleaks archive checksum. The scanner reports only its
disposition in workflow logs. Review suspicious changes privately. For a
confirmed false positive, put its full `commit:path:rule:line` fingerprint in
`.gitleaksignore` with the reason in the preceding comment. Use only the
fingerprint and reason. Inline suppressions are disabled.

The **CodeQL JavaScript and TypeScript** job runs the pinned security-extended
queries over `src`, `web/src` and `scripts`. It reports a finding count in the
workflow summary. The job status shows whether analysis completed. SARIF and
the analysis database stay in the runner. CodeQL use follows the
[CodeQL terms](https://github.com/github/codeql-cli-binaries/blob/main/LICENSE.md).

## HTTP Deployment Boundary

Codorq 1.0 is a local-first developer runtime and supports **localhost use
only**. Reverse-proxy, public-network, shared-team and multi-user deployments
are unsupported: no configuration makes them safe, and none should be described
as if it did.

There is no authentication and no authorization, and no permissive CORS layer.
Anyone who can reach these ports can access the operator control plane and its
collaboration data. Narrow Origin and request-shape guards, described below,
bound what a browser page can do; they identify no caller and restrict no
non-browser client.

- Keep `mcp-http`, `web`, and `up` bound to loopback.
- A non-loopback bind is refused unless the operator passes
  `--allow-remote-without-authentication`.
- That flag only acknowledges an unsafe deployment. It adds no authentication,
  authorization, CORS protection, or CSRF protection.
- SSH port forwarding is acceptable only because it preserves the same model:
  the browser and the service both stay loopback-local. It is not remote or
  server support.
- Do not describe the current runtime as a secure shared or Internet service.

### What the local-browser boundary actually is

Loopback keeps remote network peers out. It is not a boundary against pages
loaded in the operator's own browser, and the two HTTP surfaces bound that
differently.

**Web cockpit API.** Mutating requests (`POST`/`PUT`/`PATCH`/`DELETE`) to
`/api/*` must declare `Content-Type: application/json`, and any `Origin` header
they carry must be loopback. Anything else is refused with `415` or `403`. That
removes the request shapes a browser sends cross-origin without a preflight.
There is deliberately no setting that widens the accepted origins.

**MCP HTTP endpoint.** The cockpit guard is not wired there; MCP validates
`Origin` itself. Every request carrying an `Origin` header must carry a loopback
one, checked at the edge before any health, probe, `initialize` or session
dispatch, and refused with `403` otherwise. That check exists because absent
CORS response headers are **not** a DNS-rebinding control: an attacker-controlled
hostname can resolve to loopback, and the pre-session `initialize` path accepts
request shapes a browser sends with no preflight at all.

Only `Origin` is checked there, deliberately, so a header-only `GET` and a
protocol-valid session `DELETE` with no body stay compatible, and a non-browser
client that sends no `Origin` is unaffected — and therefore fully trusted.

The `mcp-session-id` header is a transport property, **not authentication and
not general CSRF protection**: it does not identify a caller and it does not
protect the pre-session path.

Neither surface authenticates anyone.

Authenticated multi-user/server deployment is a separate planned capability.
