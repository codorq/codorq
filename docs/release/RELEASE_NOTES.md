# Release notes: 1.0.0

Version 1.0.0 is the first public source release of Codorq, planned for 4 December 2026
(Europe/Ljubljana). It is distributed as source. Its baseline summary is in
[CHANGELOG.md](../../CHANGELOG.md), and verified agent CLI versions and active
[known issues](../../SUPPORT.md#known-issues) are tracked in [Support](../../SUPPORT.md).

## Upgrade an existing installation

Version 1.0.0 is a source-only release (`npm ci && npm run build:all`). Before upgrading an
existing installation:

1. Drain active work and stop the runtime, agent CLIs, and any other writers before backing up.
2. Follow the canonical matched-backup procedure in [Backup and Restore](../user/BACKUP_AND_RESTORE.md)
   (timestamped directory with `codorq.pg.dump`, `CODORQ_DIR` copy, SHA-256 checksums, and manifest),
   and verify the backup on an isolated target before migrating.
3. Preserve the old checkout directory untouched (build the new version in a separate directory),
   and review the migration plan (`node dist/index.js db-migrate --dry-run`) before applying migrations.
4. For an approved live rollback, stop all writers and follow the rollback steps in
   [Quick Start: Upgrade an existing installation](../user/QUICK_START.md#9-upgrade-an-existing-installation).

The [release history](RELEASE_HISTORY.md) states the compatibility boundary of every earlier version.
