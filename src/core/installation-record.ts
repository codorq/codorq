import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InstallationRecord } from './installation-state.js'

const INSTALLATION_RECORD_NAME = 'installation-state.json'

export interface InstallationRecordRead {
  record: InstallationRecord | null
  readable: boolean
}

export function installationRecordPath(dataDir: string): string {
  return join(dataDir, INSTALLATION_RECORD_NAME)
}

export function readInstallationRecord(dataDir: string): InstallationRecordRead {
  const path = installationRecordPath(dataDir)
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { record: null, readable: false }
    const value = raw as Record<string, unknown>
    if (typeof value.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.version)) {
      return { record: null, readable: false }
    }
    if (typeof value.recordedAt !== 'string' || Number.isNaN(Date.parse(value.recordedAt))) {
      return { record: null, readable: false }
    }
    return { record: { version: value.version, recordedAt: value.recordedAt }, readable: true }
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    return { record: null, readable: missing }
  }
}
