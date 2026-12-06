# Changelog

## 2026-12-05

- Fixed the Antigravity native hook doing nothing when agy starts it through a symlinked install path, such as a checkout under macOS `/var` (which resolves to `/private/var`). The hook now also compares resolved paths, so it runs from either path; importing it still runs nothing.
- Set the runtime, Cockpit, package and root lock version to 1.0.1 for the hotfix source release.
- Documented the optional MCP tool profiles in Quick Start and Getting Started, and marked OpenCode as experimental in the README.

## [1.0.1] - 2026-12-05

Codorq 1.0.1 is a source hotfix on top of 1.0.0. It contains the Antigravity native hook fix and the documentation updates listed under 2026-12-05.

A [public FAQ](docs/user/FAQ.md) was added on 2026-12-06 to document installation, agent workflows, and the 1.0.1 deployment boundary.

## [1.0.0] - 2026-12-04

Codorq 1.0.0 was published on 4 December 2026 (Europe/Ljubljana) as the first public source release. This entry describes the 1.0.0 baseline. Earlier internal packages are recorded separately.

### Baseline summary

- **Workspace & task coordination:** Manage work in a shared workspace with acceptance criteria, dependencies, roles, independent review and QA stages, and recorded approval decisions via the local Web Cockpit and MCP.
- **Agent tools & runtime:** Connect agent clients over MCP (`codorq mcp` and `codorq mcp-http`) with PostgreSQL 16+ persistence, Node.js 22 runtime, shared workspace memory and checkpoints, optional `tmux`/WezTerm pane binding and wake delivery, and opt-in context lifecycle management. See [PUBLIC_PRODUCT_CONTRACT.md](docs/user/PUBLIC_PRODUCT_CONTRACT.md) and [SUPPORT.md](SUPPORT.md#known-issues) for supported environments, verified CLI versions, and known issues.
- **Security boundary:** Mutating Web cockpit API requests are now bounded to localhost browser origins with explicit JSON content types, while the MCP HTTP endpoint validates `Origin` itself and enforces session headers after initialization. Both transports support localhost use only with no built-in authentication (see [SECURITY.md](SECURITY.md)).
- **Getting started:** The [Quick Start](docs/user/QUICK_START.md) walks through local Git delivery and checking the recorded target commit. Its upgrade guidance covers rollback preparation and approved recovery.
- **Presentation and timeline:** The presentation hub and evolution timeline explain direct agent communication, a workspace lead as the operator's contact, and oversight of several workspaces.
