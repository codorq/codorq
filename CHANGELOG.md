# Changelog

## 2026-12-13

- Recognize labeled Claude input borders, preserve drafts and queued work, and recheck a transient busy indicator before confirming submission. Routine wake retries now serialize on the same pane and defer when an unsubmitted wake cannot be safely recovered.
- Add GPT-6.3 Astra to the default Codex capability matrix at provisional tier 6, preserving exceptional-use routing and operator overrides.

## [1.0.3] - 2026-12-13

Codorq 1.0.3 is a source hotfix for Claude wake delivery and the GPT-6.3 Astra capability entry.

## 2026-12-09

- Fixed idle lead supervision periods still waking the lead every period when the lead answered the previous wake with ordinary bound work instead of a verified check-in. Bound work after delivery supersedes the wake slot rather than acknowledging it, and the period only accepted an acknowledged slot. A superseded slot now settles the period too, for Claude and Codex leads, but only when the runtime recorded that this exact wake's prompt was submitted into the lead's current session for the same unchanged state and the lead's work came after it. Work recorded before the prompt was written does not answer the wake, including work that cancels a delivery already being prepared. A refused or failed write does not answer it either, an earlier submitted wake does not answer a later one, and new or changed lead attention still reaches the lead.
- Corrected the release history for 1.0.1. It now records 1.0.0 (4 December 2026) and 1.0.1 (5 December 2026) as released public source, identically in the private history and its public copy.

## 2026-12-08

- Corrected the release history for 1.0.2. It now records 1.0.0 (4 December 2026) and 1.0.1 (5 December 2026) as released public source and 1.0.2 as the release candidate, identically in the private history and its public copy.
- Fixed Antigravity Conversation capture refusing every turn with `transcript_missing`. The capture hook now reads the native camelCase `transcriptPath`, bound to the hook's own conversation, and parses Antigravity's native step transcript: the operator's `<USER_REQUEST>` text and the agent's planner replies, without metadata, tool calls, thinking or tool output. Claude and Codex capture are unchanged.
- Fixed configured idle lead supervision periods waking the lead on every period when nothing had changed. A period whose lead attention a verified check-in already acknowledged now settles without submitting a turn. New or changed attention, review and QA handoffs, approval wakes, an unacknowledged wake and one bounded retry for idle owned work still reach the lead.
- Fixed the release archive omitting the FAQ that the README and this changelog link. The archive now ships `docs/user/FAQ.md`, and the FAQ's links resolve inside the archive.
- Set the runtime, Cockpit, package and root lock version to 1.0.2 for the hotfix source release.
- Updated the FAQ and SUPPORT for 1.0.2. The FAQ now describes the 1.0.2 source release and keeps the 1.0.1 snapshot as the previous release. The deferred automatic `/compact` known issue is no longer listed as planned for 1.0.1.
- Filtered standalone no-change replies (such as `Nothing new.` or `Brez novih opravil za leada.`) in Conversation when tied to an exact automatic generic lead wake (`codorq-wake: lead`). Ordinary check-in, directed, approval and manual turns, substantive replies, attachments, and history with absent or mismatched session provenance stay visible.
- Made the active release the first thing a lead sees on every check-in and wake. `workspace_my_work` gives the lead `leadView.releaseProgress`, and compact detail gives `leadDelivery.releaseFirst` ahead of the personal queue. Both show each active release's done/total leaves, whether nothing is running, stage counts with task ids, the idle fleet, and one next action with its owner or exact gate. A stalled release also appears in the receipt headline, so an empty personal queue no longer hides release work. The lead skill and Role Guides now call `workspace_my_work` first on a lead wake, because `channel_read` alone never acknowledges it. Worker check-ins and lead wake delivery and deduplication are unchanged.

- **Legacy source-custody retention & standalone-clone rebind (`165bc1d0`):**
  - Added `custodyMode: "cross_owner_custodian_v1"` on `deliveryReceipt.cleanup` for transport-bound leads to retain a QA-accepted source clone owned on disk by a differing physical custodian, with `originalOwnerAgentId` and SHA-256-verified `custodianEvidence.artifacts`, without altering original implementer, reviewer, QA, or default mismatch rejection.
  - Added optional `allowStandaloneClone` on `task_recover_source_worktree` so the current transport-bound lead can rebind a stale legacy `metadata.worktreePath` to a verified standalone clone of the workspace repository (including shallow clones), checking standalone `.git`, shared repository commit identity, branch, and full commit/tree match while preserving `originalWorktreePath`.

## [1.0.2] - 2026-12-09

Codorq 1.0.2 is a source hotfix on top of 1.0.1. It contains the idle lead supervision fix, the Conversation no-change lead-wake reply filter, release progress at the start of every lead check-in, Antigravity Conversation capture, the FAQ packaging fix and the documentation updates listed under 2026-12-08.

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
