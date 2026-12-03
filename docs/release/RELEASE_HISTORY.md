# Codorq release history

The 1.0.0 public source release and every earlier Codorq package, newest first. Versions before 1.0.0
were internal packages. Only an upgrade needs this history; a first installation does not.
`RELEASE_NOTES.md` describes the current version.

Each section states its identity, the delta from the package before it, what an operator has to do,
the compatibility boundary, the validation that was actually completed, and the known limitations
at the time. Where a fact could not be recovered from an immutable artifact it says so instead of
guessing.

## Public source release — 1.0.0

- **Version:** `1.0.0` in the runtime, Cockpit, package metadata and root lock metadata.
- **Release status:** Released as public source on 3 December 2026.
- **Archive status:** No release archive is built; 1.0.0 is distributed as source.

### Compatibility boundary

Version 1.0.0 is a source release. Use the installation and upgrade guidance shipped with that
source. Before upgrading an existing installation, back up its PostgreSQL database and review
the migration plan for that installation.

## 0.5.1 — early-access hotfix, 5 November 2026

- **Version:** `0.5.1` in package metadata and the root lock metadata; dependency resolutions are unchanged by this version patch.
- **Release status:** Internal early-access target. The accompanying qualification record states the exact artifact and completed checks; this history does not establish email distribution or public publication.
- **Archive status:** Consult the accompanying checksum and qualification record for the built artifact and its delivery status.
- **Archive filename:** `codorq-0.5.1-early-access.zip`, containing one `codorq-0.5.1/` folder. Verify the external checksum before installing.
- **Baseline:** distributed 0.5.0 early access, including its full-manual documentation revision. Its original archive remains unchanged.

### What's new since 0.5.0

Current-pane Claude startup identity guidance, verified Claude after-clear continuity, visible manual Codex startup and agent-role instructions, held-claim wake handling, verified Codex compact reconciliation, complete bounded check-in pages, capture isolation and resource-guard corrections. `RELEASE_NOTES.md` in the same archive is the authoritative delta; the companion qualification record identifies the exact artifact and its checks.

### Required operator action

Back up database/local state, stop, install into a new folder, preserve the same PostgreSQL connection and `CODORQ_DIR`, apply only pending migrations, refresh/diagnose hooks and skills, then verify health and existing-agent continuity. Selected-file replacement is unsupported.

### Compatibility boundary

Node.js 22.x, npm 10+, PostgreSQL 16+, and tmux for pane control remain required. Hook/helper changes require the new-folder flow; the version number alone does not imply a new migration. Preserve backups for rollback.

### Validation evidence

The accepted source baseline has green CI. All four hotfix components passed independent source review and focused QA, including 144 registration/identity checks. The accompanying qualification record reports the exact combined-source CI, builds and extracted-archive checks; component results alone do not certify an installation or every client family.

### Known limitations

Advisory context policy remains the default; automatic resets require opt-in policy and allowlisted actions. Capture delays and some escalation paths remain. A refused runtime session start can still leave an existing registration without a runtime session; failure-atomic registration is a separate 1.0 follow-up. No all-client reconnect guarantee or quantified token-saving claim.

## 0.5.0 — limited early-access candidate, 4 November 2026

- **Version:** `0.5.0` in the package and its built runtime.
- **Archive filename:** `codorq-0.5.0-early-access.zip`.
- **Release date:** 4 November 2026 (limited early-access artifact).
- **Source:** the initial runtime candidate is `ae47b479`; the accompanying validation record identifies the exact archive and any documentation-only revision. This record does not infer publication or distribution from a local build.

### What's new since 0.4.1 and the 0.4.2 local candidate

Workspace and release navigation, task review/QA/delivery flow, identity continuity, guarded wake delivery, context management and conversation capture privacy. `RELEASE_NOTES.md` in the same archive is the authoritative delta. The documentation revision adds the full existing operator manual and offline HTML without changing runtime bytes.

### Required operator action

Back up PostgreSQL and `CODORQ_DIR`, install into a new folder, apply and verify migrations, reinstall hooks and synchronize skills. Follow `QUICK_START.md` for either 0.4.1 or 0.4.2. A documentation-only revision of an already installed 0.5.0 needs no new migration or runtime installation.

### Compatibility boundary

Node.js 22, PostgreSQL 16 or later and the existing database/local state are required. After migration, rollback requires restoring the pre-upgrade database backup before starting the old version. The available local 0.4.2 archive was the layout template; the distributed 0.4.1 archive was unavailable for a fresh byte-level comparison.

### Validation evidence

The extracted archive passed production dependency installation and isolated PostgreSQL 16 migration, startup and HTTP smoke. The accompanying checksum and validation record bind the actual independent artifact review and QA to one archive. Full CI was not green when limited early access was prepared; visual UI and all-family fresh/warm installed-client onboarding remain unverified.

### Known limitations

Conversation capture may lag and stalled-work escalation can be missed. These were limitations of the original package; the later 0.5.1 hotfix candidate above records the revised delivery plan without changing the original archive. See the accompanying qualification record; artifact creation does not establish a full product or client PASS.

## How the archive digests below were established

`shasum -a 256` over the archives retained in the release directory reproduces the published
`a48ada6f…` digest for 0.3.0 exactly, and the retained `codorq-0.3.0.zip` and
`codorq-0.3.0-candidate-r5.zip` are byte-identical. That is why the 0.2.0 and 0.1.0 digests below —
which were never published with their original hand-off — are quoted as identities of the retained
archives: the same method reproduces a published checksum for the one release that has one.

---

## 0.4.2 — local internal candidate, 10 September 2026

- **Version string in the package:** `0.4.2` in `package.json`, `package-lock.json`, the backend
  health response and the operator UI.
- **Source baseline:** fresh current-main commit `33fa3ae7` (`fix(release): keep maintainer skill
  out of shipped templates`), with the shipped 0.4.1 common baseline at `ffd49237`.
- **Source lineage:** the four approved 0.4.2 baseline commits `e51f35da`, `e67156a2`, `78a47edd`,
  and `ac783869`, followed by the independently QA-passed terminal-binding wake series
  `30b3b3e6`, `284c9dde`, `273f376f`, `11ed0cfc`, and `dbaf9e49`.
- **Integration manifest:** the internal handoff records the source task, exact QA commit, tested
  base, resulting integration commit, and validation checks without putting internal identifiers in
  recipient-facing documentation.
- **Archive filename:** `codorq-0.4.2-early-access.zip` (the package layout root remains
  `codorq-0.4.2`; the generic `codorq-0.4.2.zip` name is not the candidate being handed off).
- **Release date:** 10 September 2026.
- **Archive status:** local candidate only. It has not been uploaded, emailed, published, or used
  to replace a prior artifact.

### What's new since 0.4.1

Wake delivery fails closed after an agent exits or when fresh operator input appears, while
exhausted assigned cycles are classified as self-clearing rather than terminal stalls. WezTerm
tab-title updates now use pane-scoped provenance under tmux and leave a tab unchanged when
ownership cannot be proved.

### Required operator action

Follow the existing ordered upgrade sequence in `START_HERE.html` and `QUICK_START.md`. Install into a new directory and
preserve the existing PostgreSQL database and `CODORQ_DIR`; do not overwrite a live data directory.

### Compatibility boundary

Unchanged from 0.4.1: Node.js 22.x, npm 10+, PostgreSQL 16+, and tmux for pane control and
automated wake injection. SQLite remains test/import-only rather than a runtime fallback.

### Validation evidence

`RELEASE_NOTES.md` in the same archive is the authoritative delta. The exact local candidate passed
135 focused wake, session, liveness, and title checks; 26 release, package, version, and guide
checks; TypeScript validation; backend/frontend builds; clean production dependency installation;
archive sanitation; and exact path parity against the distributed 0.4.1 package. Isolated test-only
SQLite clean-start and 0.4.1-to-0.4.2 upgrade smoke runs returned the 0.4.2 health response and
operator UI. The external sidecar records the archive digest.

### Known limitations

This is a local internal candidate, not a published release. The isolated smoke runs do not change
the production PostgreSQL requirement, and no archive has been uploaded, emailed, or published.

---

## 0.4.1 — distributed early-access package, 7 September 2026

- **Version string in the package:** `0.4.1` in `package.json`, `package-lock.json`, the backend
  health response and the operator UI.
- **Status:** distributed early-access package and compatibility baseline for 0.4.2.
- **Source branch:** `release/0.4.1-dogfood`.
- **Source commit:** `ffd4923773caf80395f960310cb1570058612a38` at the time this in-archive
  history was written. The handoff notes record the exact packaged commit if a later documentation
  correction is required before the archive is cut.
- **Archive filename:** `codorq-0.4.1-early-access.zip`
- **Archive SHA-256:** `af561948f27f8184820c822d29da82926547390a31f41d87ead5c28302dc90cb`.
- **Release date:** 7 September 2026.

### What's new since 0.4.0

`RELEASE_NOTES.md` in the same archive is the authoritative delta. The main addition is bounded
release planning: optional ranked releases above the existing Summary → Task hierarchy, an
explicit Backlog for unplanned work, operator controls to move whole task subtrees between them,
and an activation gate that prevents planned, released or cancelled work from being claimed while
leaving in-flight work alone. Wake delivery is hardened for current Claude and OpenCode terminal
shapes: active panes and already queued wakes are detected without depending on one exact status
sentence, a mere heartbeat no longer acknowledges a wake, retry delivery is capped and escalated,
and an unreachable lead eventually reaches the operator. The same candidate also includes the
post-0.4 task-routing, assignment, stage-transition and test-process cleanup fixes listed there.

### Required operator action

Follow the ordered upgrade path in `START_HERE.html` and `QUICK_START.md`: stop the old runtime, back up the database and
data directory, install this package in a new directory, migrate the existing PostgreSQL database,
reinstall and diagnose the hooks from the new directory, then start the runtime. Existing tasks
remain in Backlog; creating or activating a release is an explicit operator decision.

### Compatibility boundary

Unchanged from 0.4.0: Node.js 22.x, npm 10+, PostgreSQL 16+, with macOS and Linux supported and
Windows 11 supported through WSL 2 only. tmux is still required for pane control and automated wake
injection, but the MCP task workflow remains usable without terminal control. SQLite remains an
isolated-test and historical-import facility, not a runtime backend.

### Validation evidence

The exact candidate passed the combined wake and release suite (273/273), the PostgreSQL release
migration and document/package gates (6/6, including 2/2 PostgreSQL checks with no skips), the
version-consistency test, TypeScript typecheck, the complete backend/frontend build, a production
dependency audit with zero vulnerabilities, and a live local migration/runtime/MCP/UI/API smoke.
The final handoff records the complete-suite result and the reproducible archive digests obtained
after this in-archive document is committed.

### Known limitations

This is still an internal candidate, not the public open-source release. The public repository,
security, contribution-governance, trademark and website gates remain separate work. Release rank
is planning order rather than an execution dependency; only activation gates new claims. Running
work is warned about when moved but is not stopped. Terminal wake delivery still depends on a live,
classifiable pane and fails closed when the runtime cannot prove that typing is safe.

---

## 0.4.0 — internal package, 5 September 2026

- **Version string in the package:** `0.4.0` in both `package.json` and `package-lock.json`.
  The integrated release candidate produces `codorq-0.4.0.zip`; the filename and runtime agree.
- **Candidate label:** none. This is the handed-over internal package, not a numbered candidate;
  earlier releases used an `rN` suffix while candidates were still being withdrawn and replaced.
- **Source branch:** `release/ce97cb6d-0.4.0-recut`, which extends the reviewed release branch
  `release/c737a6ac-0.4.0-handoff` (tip `b44498a`, itself cut from the integrated release candidate
  `736acaeee687bd4fc3ef354405ac98110170989f`) with the accepted fixes that landed after that cut.
- **Supersedes:** the first 0.4.0 build of 5 September 2026, archive SHA-256
  `f6312b12eadf88a3029aae559d04a60abf0aff9812113eb072ec2f5204ba8cf2` from source commit
  `b44498a`, which was withdrawn before distribution and must not be used. This document ships in
  both; the handoff-level `INTERNAL_RELEASE_NOTES.md` states which build you hold.
- **Archive filename:** `codorq-0.4.0.zip`
- **Source commit and archive SHA-256:** recorded in `INTERNAL_RELEASE_NOTES.md` in the handoff
  directory, not here. This file ships *inside* the archive, and a document cannot carry the
  checksum of an archive that contains it. Packaging also writes `codorq-0.4.0.zip.sha256` beside
  the archive, and `SHA256SUMS` in the handoff covers every delivered file.
- **Reproducibility:** the archive is built twice from the source commit and compared; the two
  builds are byte-identical, so the published digest is a property of the commit rather than of
  the machine that packaged it.
- **Release date:** 5 September 2026.

### What's new since 0.3.0

`RELEASE_NOTES.md` in the same archive is the authoritative delta, traced claim by claim to this
package's `CHANGELOG.md`. In summary: security hardening (identity-authorized pane prompts, no
self-approval on protected actions, bounded cockpit API requests, owner-only local runtime state,
an explicit acknowledgement before a non-loopback bind), OpenCode as a live-validated family with
its native TUI as the default mode, opt-in Jira In Progress synchronization, delta-first lead
check-ins, a documented post-crash fleet recovery procedure, a dated product presentation suite in
the archive, and a long list of cockpit, presence and wake-delivery fixes. The recut adds the
Admin-configurable context policy, the lead-only check-in cursor, explicit check-in intent, the
pane-binding warning fix and the two idle-agent busy-refusal fixes.

### Required operator action

Four items, listed in full in `RELEASE_NOTES.md`: reinstall hooks from the new package,
acknowledge a non-loopback bind explicitly if you use one, expect OpenCode to default to its native
TUI with the linear adapter opt-in, and expect newly written local runtime state to be owner-only.
`START_HERE.html` and `QUICK_START.md` have the ordered upgrade sequence.

### Compatibility boundary

Unchanged from 0.3.0: Node.js 22.x, npm 10+, PostgreSQL 16+ for real multi-agent use, macOS and
Linux supported, Windows 11 only through WSL 2 with the runtime, Postgres, tmux, the agent CLIs and
the channel socket all inside the same distribution. Native Windows execution, native terminal
control and named-pipe transport remain unsupported. SQLite is not a runtime store; it is retained
only for isolated automated tests and the SQLite-to-Postgres import command.

### Validation evidence

Recorded for the exact packaged commit in the handoff directory's `INTERNAL_RELEASE_NOTES.md`
§ Validation of this build, and per task in Codorq: the recut task carries the two consecutive
loaded full-suite runs, typecheck, build, content audit, PostgreSQL fresh-install and direct-upgrade
smokes, and the double-build digest comparison, with anything not run named as not run. This file
ships inside the archive, so it cannot carry results computed after the commit it belongs to.

### Known limitations

Carried forward from 0.3.0 unless a task in this candidate closes one: the dependency audit still
reports advisories with no critical findings and reachability has not been established, so the
runtime should stay bound to localhost; automatic memory distillation remains
experimental/operator-reviewed; the public open-source release has a separate security and
repository-hygiene gate that this internal handoff does not complete.

---

## 0.3.0 — internal candidate r5, 28 August 2026

- **Version:** `0.3.0` (confirmed inside the archive's `package.json`)
- **Candidate:** `r5`. Earlier `r4` archives were withdrawn and must not be used; the retained
  `codorq-0.3.0-candidate-r4-WITHDRAWN.zip` is kept only as a record.
- **Source commit:** `55b6800f532a4c769810d7732eea0d1cab3796d8`
- **Source branch:** `release/codorq-0.3-candidate-r5`
- **Archive filename:** `codorq-0.3.0.zip`
- **Archive SHA-256:** `a48ada6f4712ff7815cd254f64c794f212a8bfbb298e26d07f5ba6e42bf87510` (published
  with the handoff in `SHA256SUMS`, and reproduced from the retained archive)
- **Handoff bundle:** `codorq-0.3.0-r5-handoff.zip`, SHA-256
  `71795443d3a92f4519c041c34cad439b0eff304c2ad1fb7d668991f94e5816f4`, containing the archive, its
  checksums, and that release's own notes.

### What's new since 0.2.0

From the r5 notes, which remain the authoritative record for this release: more reliable agent
identity and continuity; safer and more observable prompt delivery; stronger workflow, review and
QA integrity; a clearer operator cockpit; and hardening of installation, diagnostics and the
release process itself. That release also folded in the consolidated field findings from the
external reviewer's earlier regression pass.

### Required operator action

Install into a fresh directory rather than over 0.2.0. For an upgrade that keeps continuity: stop
0.2.0, back up both durable stores (the database and `CODORQ_DIR`), then run `postgres:init` once
from 0.3.0 to apply the forward migrations before starting. **Do not start 0.2.0 again against the
migrated database** — rollback requires restoring the pre-upgrade database and `CODORQ_DIR`.
Codorq does not load `.env` or `codorq.env.local`, so the connection variables must be exported in
the shell.

### Compatibility boundary

Node.js 22.x required, and only 22.x. npm 10+ and PostgreSQL 16+ for serious multi-agent use.
macOS and Linux supported for the internal test. Windows 11 through WSL 2 only, with everything in
one distribution. Native Windows runtime execution, native terminal control and named-pipe channel
transport were neither supported nor tested. SQLite for an isolated smoke test only.

### Validation evidence

Node 22 suite: 2,682 passing, 1 skipped. TypeScript typecheck and the full backend and web build
passed. Release allowlist, archive listing, a fresh production dependency install, CLI startup, MCP
health and preflight all passed. Independent review and independent QA each accepted the exact
source commit and archive checksum.

### Known limitations at the time

It remained an internal candidate pending an external regression retest and a clean Windows
11/WSL 2 lifecycle test. Automated transport coverage verified copy-mode cancellation and
exactly-once submission, but the post-rebuild live Codex and Antigravity pane probe on the deployed
r5 runtime was still outstanding. The production dependency audit reported advisories with no
critical findings and unestablished reachability, so the candidate was to stay bound to localhost.
Automatic memory distillation was experimental/operator-reviewed. The public open-source release
had its own separate gate.

---

## 0.2.0 — internal package, 19 August 2026

- **Version:** `0.2.0` (confirmed inside the retained archive's `package.json`)
- **Candidate label:** none recorded; this package predates the `rN` convention.
- **Source commit:** **not recoverable.** No tag, branch or in-archive marker records it, and the
  repository version string stayed `0.2.0` across many commits, so it cannot be inferred from
  `package.json` either.
- **Archive filename:** `codorq-0.2.0.zip`
- **Archive SHA-256:** `34effdc09408f46346c72f257adcf2974c6e63365838c357ce62c979a2b6bd24`
  (computed from the retained archive; no checksum was published with the original handoff)
- **Release date:** 19 August 2026, from the retained archive and its listing file.

### What's new since 0.1.0

**Not reconstructable at release granularity.** No release notes were written for this package, and
`CHANGELOG.md` is organised by date rather than by internal release, so the 0.1.0-to-0.2.0 delta
cannot be stated without inventing a boundary. The dated entries between 14 June and 19 August 2026
in `CHANGELOG.md` are the honest record. Note that the semantic-version section `[0.2.0]` in that
file is dated 20 February 2026 and describes an earlier repository milestone, not this package.

### Required operator action

None recorded. The 0.3.0 notes describe the 0.2.0-to-0.3.0 upgrade as needing a fresh install
directory plus a one-time forward migration, which implies 0.2.0 was in normal use with its own
database and `CODORQ_DIR`.

### Compatibility boundary

Not separately documented. Node.js 22.x and PostgreSQL were already the runtime baseline by this
point; the explicit boundary statement first appears in the 0.3.0 notes.

### Validation evidence

Not recorded in a durable artifact. The retained archive and its listing file are the only
evidence that this package was built and shipped.

### Known limitations at the time

Not recorded.

---

## 0.1.0 — first internal package, 14 June 2026

- **Version:** `0.1.0` (confirmed inside the retained archive's `package.json`)
- **Candidate label:** four successive internal-zip tags exist for this version, which is how the
  candidates were tracked before the `rN` convention:
  `internal-zip-0.1.0-20260614` (`f2f7f16`), `.2` (`079b35a`), `.3` (`0154435`), `.4` (`96655c3`),
  all dated 14 June 2026. The newest, `internal-zip-0.1.0-20260614.4`, is the baseline the current
  candidate's delta is measured from.
- **Source commit:** `96655c396f5678a4ceba6680d6a412af4313fd10` for that newest tag. **Which of the
  four tags the retained archive was built from is not recorded** — the archive carries no commit
  marker, and its file date is later than all four tags, so it may be a rebuild.
- **Archive filename:** `codorq-0.1.0.zip`
- **Archive SHA-256:** `5adc919c954068cb18aa96c7d310173c7ecdf0602d70db50f1f264e3d9be308b`
  (computed from the retained archive; no checksum was published with the original handoff, and see
  the caveat above about which commit it was built from)
- **Release date:** 14 June 2026 for the tagged candidates.

### What's new since the preceding version

Not applicable: this is the first internal package.

### Required operator action

None. This was a first installation for its recipients.

### Compatibility boundary

Not separately documented for this package.

### Validation evidence

The tag `internal-zip-0.1.0-20260614.4` is titled "Fix CI test compatibility for internal zip",
which records that CI was being made to pass for the internal zip at that point. No release-level
validation summary was written.

### Known limitations at the time

Not recorded.
