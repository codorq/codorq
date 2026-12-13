# Codorq release history

Codorq 1.0.0 is the first public source release. Earlier versions were internal packages.
Operators upgrading an existing installation should follow the [backup and recovery guide](../user/BACKUP_AND_RESTORE.md).

## Public source release — 1.0.3

- **Version:** `1.0.3` in the runtime, Cockpit, package metadata and root lock metadata.
- **Release status:** Release candidate. The release date is added when the source is published.
- **Archive status:** No release archive is built. Version 1.0.3 is distributed as source.

This hotfix recognizes labeled Claude input borders, protects
pending wake text against a second paste, and checks for a transient busy indicator after Enter.
GPT-6.3 Astra is available at provisional tier 6 under the existing exceptional-use rules.

### Compatibility boundary

Version 1.0.3 follows the 1.0.2 source installation procedure. Back up the database and data
directory before upgrading. Keep the existing database and data directory, rebuild the runtime
and Cockpit, and follow the database migration and restart steps in the upgrade guide.
Startup adds missing capability entries and preserves operator overrides.

## Public source release — 1.0.2

- **Version:** `1.0.2` in the runtime, Cockpit, package metadata and root lock metadata.
- **Release status:** Released as public source on 9 December 2026. The date is given in Europe/Ljubljana time.
- **Archive status:** No release archive is built; 1.0.2 is distributed as source.

### What's new since 1.0.1

Version 1.0.2 is a source hotfix. Idle lead supervision no longer wakes the lead when nothing
changed, Conversation hides standalone no-change replies to the automatic lead wake, every lead
check-in opens with release progress, Antigravity conversations are captured from the native
transcript, and the FAQ, updated for 1.0.2, ships in the source distribution.
[CHANGELOG.md](../../CHANGELOG.md) lists each change.

### Compatibility boundary

Version 1.0.2 changes no database schema. Isolated upgrades from public 1.0.0 and 1.0.1 applied
no new migration and left the schema identical to a fresh installation. Use the installation and
upgrade guidance shipped with that source, and back up the PostgreSQL database before upgrading an
existing installation.

## Public source release — 1.0.1

- **Version:** `1.0.1` in the runtime, Cockpit, package metadata and root lock metadata.
- **Release status:** Released as public source on 5 December 2026.
- **Archive status:** No release archive is built; 1.0.1 is distributed as source.

### Compatibility boundary

Version 1.0.1 is a source hotfix on top of 1.0.0 with the Antigravity native hook fix and
documentation updates. Use the installation and upgrade guidance shipped with that source.

## Public source release — 1.0.0

- **Version:** `1.0.0` in the runtime, Cockpit, package metadata and root lock metadata.
- **Release status:** Released as public source on 4 December 2026 (Europe/Ljubljana).
- **Archive status:** No release archive is built; 1.0.0 is distributed as source.

### Compatibility boundary

Version 1.0.0 is a source release. Use the installation and upgrade guidance shipped with that
source. Before upgrading an existing installation, back up its PostgreSQL database and review
the migration plan for that installation.

## Upgrade guidance for earlier internal packages

These compatibility checkpoints describe what an existing installation may cross on its
way to 1.0. Follow the current installation and backup guides for the upgrade procedure.

## Upgrade checkpoint — 0.5.1

### What's new since 0.5.0

The package updated Claude and Codex session continuity, wake handling, bounded check-in
delivery, and shared-host resource checks.

### Required operator action

Stop writers, back up PostgreSQL and `CODORQ_DIR` as a matched pair, and install into a
new directory. Carry forward the connection and data settings. Apply pending migrations,
refresh hooks and skills, then verify runtime health and existing-agent continuity.

### Compatibility boundary

Node.js 22, npm 10+, and PostgreSQL 16+ remain the baseline. Pane control uses tmux.

## Upgrade checkpoint — 0.5.0

### What's new since 0.4.1

The package expanded workspace and release navigation, recorded review and delivery,
and added controls for context lifecycle and conversation capture.

### Required operator action

For an upgrade from 0.4.1 or 0.4.2, back up the two durable stores, install into a
new directory, apply and verify pending migrations, and refresh hooks and skills.

### Compatibility boundary

Use Node.js 22 and PostgreSQL 16+. For rollback after a migration, use the matched
pre-upgrade backup and the approved recovery procedure before restarting old code.

## Upgrade checkpoint — 0.4.2

### What's new since 0.4.1

This package tightened wake delivery and pane ownership checks for terminal title updates.

### Required operator action

Confirm the installed package before attributing changes. Install into a new directory
and preserve the existing PostgreSQL database and `CODORQ_DIR`.

### Compatibility boundary

The schema migration baseline is shared with 0.4.1, so that baseline alone leaves
both versions possible. The runtime baseline remains Node.js 22 and PostgreSQL 16+.

## Upgrade checkpoint — 0.4.1

### What's new since 0.4.0

This package added bounded release planning and a Backlog for unplanned work.

### Required operator action

Stop the old runtime, back up both durable stores and install into a new directory.
Apply pending PostgreSQL migrations, refresh and diagnose the hooks, then start the
runtime. Existing tasks stay in Backlog until an operator assigns them to a release.

### Compatibility boundary

Use Node.js 22, npm 10+, and PostgreSQL 16+. Pane control and terminal wake delivery
require tmux.

## Upgrade checkpoint — 0.4.0

### What's new since 0.3.0

This package tightened pane identity checks and local server access controls.

### Required operator action

Refresh hooks from the new checkout and review local runtime file permissions and
connection settings before restarting.

### Compatibility boundary

Use Node.js 22 and PostgreSQL 16+. SQLite is available for tests and historical import.

## Upgrade checkpoint — 0.3.0

### Required operator action

Stop writers and back up PostgreSQL and `CODORQ_DIR` before applying forward migrations
in a fresh installation directory. If rollback is needed, recover the matched
pre-upgrade pair before restarting old code.

### Compatibility boundary

The documented baseline uses Node.js 22, npm 10+, and PostgreSQL 16+.

## Upgrade checkpoint — 0.2.0

### Required operator action

For an installation using this baseline, keep the old checkout and both durable stores.
Use the current backup and migration guidance before starting the new checkout.

## Upgrade checkpoint — 0.1.0

First installation baseline for the earlier internal packages. Use the current backup
and migration guidance when upgrading an existing installation from this baseline.
