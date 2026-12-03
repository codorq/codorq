import { computeInstallationState } from '../core/installation-state.js'
import type { InstallationRecordRead } from '../core/installation-record.js'
import type { SetupCheck, SetupSnapshot } from './contracts.js'

export function setupSnapshot(record: InstallationRecordRead, version: string, checks: SetupCheck[] = [], checkedAt: string | null = null): SetupSnapshot {
  const state = computeInstallationState({
    targetVersion: version,
    record: record.record,
    recordReadable: record.readable,
    probe: { reachable: false, existingSchema: null, appliedMigrationIds: [], error: 'unreachable' },
    migrationRegistry: [], releaseHistory: ''
  })
  return {
    mode: state.status === 'existing' ? 'existing' : 'unknown',
    targetVersion: version,
    installedVersion: state.installedVersion,
    checkedAt,
    checks,
    installAvailable: false,
    stage: 'unchecked'
  }
}
