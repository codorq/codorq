# Codorq preflight smoke matrix

Use this checklist on the platform and agent clients you intend to run. Record the
candidate, Node.js version, OS, installed client versions and observed results.
An unchecked row means the check remains unverified.

## Platform preflight

| Host | Run location | What to confirm |
|---|---|---|
| macOS | Native shell | The required binaries resolve on the operator's PATH. In managed terminal mode, tmux resolves in the same environment as Codorq. |
| Linux | Native shell | The required binaries and the installed client configuration resolve for the runtime user. |
| Windows with WSL 2 | One WSL distribution | Run the runtime and clients inside the same distribution. Verify the Unix socket in the selected Codorq data directory if channels are enabled. |

Use Node.js 22.x and the [installation requirements](../../README.md). Native Windows
is outside the supported operator path. Record WSL 2 results from an actual WSL
installation.

1. From a source checkout run `npm run dev -- diagnostics`. From a built installation
   run `node dist/index.js diagnostics`. Review the system checks and the families
   you installed.
2. Run `node dist/index.js hooks-doctor` if using managed hooks. Review the checks for
   your selected families. Verify authentication in the actual client.
3. In an isolated test installation, repeat preflight with an absent client
   configuration and record the diagnostic. Use a separate client profile for the test.
4. If using channels, verify the configured test socket. The default basename is
   `codorq-channel.sock` under the data directory. For a side-by-side test, select a
   distinct PostgreSQL database, `CODORQ_DIR`, listener ports and socket. Run
   `node dist/index.js channel-post --help` for the message arguments, and verify a
   message reaches the intended runtime. After stopping it, confirm the socket
   diagnostic names the target and recovery options.

## Cockpit smoke

After building the source with `npm run build:all`, start the isolated runtime and
open its Cockpit at the configured web URL. Confirm the navigation and workspace
content load. Capture the page and observed result if this is a release check.

The source repository includes `scripts/ui-smoke-screenshot.mjs` for an automated
Chromium screenshot in an isolated test environment. It expects Playwright and a
Chromium browser. Set `CODORQ_UI_URL` to the test runtime if it uses a custom port.
A Cockpit screenshot still leaves installed-client onboarding to verify separately.

## Installed-client onboarding report (deployment requirement)

Source tests and a binary/version listing are not installed-client onboarding evidence. Use an isolated runtime/database and owned pane for each available execution family. Record fresh startup with explicit model and the required roles (developer, QA, and both in the contract cases); verify registration, the terminal/session binding, an authenticated `workspace_my_work`, and warm resume retaining identity. Do not claim real work. Capture native process ancestry from each client's actual tool shell, the MCP results with proof tokens removed, and exact installed client version. A tool process outside the pane, missing access or unavailable client remains unverified; do not force a public-ID bind or run provider commands in unrelated live panes.

After `npm run build:all`, write a JSON report with `schemaVersion: 1`, full `sourceCommit` from candidate HEAD, `buildSha256` of `dist/index.js`, `contractSuite: "pass"`, and one `families` row for each of `codex`, `claude`, `antigravity`, `opencode`. Each passing row requires:

- `family`, `status: "pass"`, `clientVersion`, `platform`, `testedAt` (UTC).
- Actual `paneId`, `clientPid`, `processEvidencePath` relative to the report, and its `processEvidenceSha256`. Evidence must contain the native client/tool/pane ancestry, not a fixture or a focused-pane lookup.
- `freshRegistration`, `terminalBinding`, `authenticatedCheckIn`, `rolesAndModel`, `warmResume`, each `"pass"`; `claimedRealWork: false`.

For inaccessible clients record `status: "unavailable"` or `"unverified"` and a concrete `reason`. Keep these records in the report: the deployment gate reports each remaining failure and exits nonzero. An independent reviewer must assess the captured evidence; the script checks report completeness and hashes, not whether a human account or provider is actually usable. Run `CODORQ_ONBOARDING_REPORT=/absolute/report.json npm run check:deployment` from the exact source checkout. Recipient packaging requires this report even when using prebuilt artifacts; an unavailable family cannot silently become PASS.
