import { isAbsolute, basename } from 'node:path'
import { SETUP_FAMILIES, type SetupFamily, type SetupSnapshot, type SetupStep, type WorkerEvent } from './contracts.js'
import type { WorkerConfig } from './coordinator.js'
import { inspectSetupPrerequisites } from './probes.js'
import { setupPostgresConfig, openSetupTarget, SetupRefusal } from './postgres.js'
import { inspectClient, configureClient } from './clients.js'
import type { SkillFamily } from '../shared-skill-families.js'

class SetupCancelled extends Error {}
export interface SetupWorkerPorts {
  postgresConfig: typeof setupPostgresConfig
  openTarget: typeof openSetupTarget
  inspectClient: typeof inspectClient
  configureClient: typeof configureClient
}
const WORKER_PORTS: SetupWorkerPorts = { postgresConfig: setupPostgresConfig, openTarget: openSetupTarget, inspectClient, configureClient }
export async function runSetup(mode: 'check' | 'install', families: SetupFamily[], config: WorkerConfig,
  emit: (event: WorkerEvent) => void, cancelled: () => boolean, ports: SetupWorkerPorts = WORKER_PORTS) {
  const boundary = () => { if (cancelled()) throw new SetupCancelled() }
  const step = async (id: SetupStep, action: () => Promise<void>) => {
    boundary(); emit({ type: 'step', step: id, verified: false })
    await action()
    emit({ type: 'step', step: id, verified: true })
  }
  let target: Awaited<ReturnType<typeof openSetupTarget>> | null = null
  let phase: 'succeeded' | 'failed' | 'cancelled' = 'failed'
  try {
    boundary()
    const checks = inspectSetupPrerequisites(families, process.version, process.platform)
    const snapshot: SetupSnapshot = { mode: 'unknown', targetVersion: config.version, installedVersion: null,
      checkedAt: new Date().toISOString(), checks, installAvailable: false, stage: 'checked' }
    emit({ type: 'step', step: 'preflight', verified: false })
    // Unsupported required selections and Node failure are evaluated before any install write.
    if (checks[0].status === 'pass') {
      try {
        target = await ports.openTarget(ports.postgresConfig(process.env), config.dataDir, mode === 'install')
        snapshot.mode = target.mode; snapshot.installedVersion = target.installedVersion
        checks[1] = { ...checks[1], status: 'pass', detail: target.mode === 'existing' ? 'Existing installation detected. Fresh setup is unavailable.' :
          target.mode === 'resume' ? 'A matching setup attempt was verified. Retry can resume its owned changes.' : 'The target was inspected and is available for a fresh setup.' }
      } catch { checks[1].detail = 'PostgreSQL or safe target ownership could not be verified. No installation writes were made.' }
      for (const family of families) {
        boundary()
        if (family === 'opencode') continue
        const check = checks.find(item => item.id === family)!
        try {
          await ports.inspectClient(config.rootDir, family, false)
          check.status = 'pass'; check.detail = 'Shipped setup inputs and selected client configuration were inspected.'
        } catch { check.detail = 'Selected client setup inputs or private configuration could not be verified.' }
      }
    }
    snapshot.installAvailable = (snapshot.mode === 'fresh' || snapshot.mode === 'resume') && checks.every(item => !item.required || item.status === 'pass')
    emit({ type: 'snapshot', snapshot })
    if (mode === 'check') { phase = 'succeeded'; return }
    if (snapshot.mode === 'existing' && target && checks.every(item => !item.required || item.status === 'pass')) {
      // A completed matching attempt can be read back without reapplying setup or touching its record.
      boundary()
      await target.verifyCompleted(config.version)
      for (const family of families) {
        if (family === 'opencode') throw new SetupRefusal()
        await ports.inspectClient(config.rootDir, family, true)
      }
      await target.verifyCompleted(config.version)
      for (const id of ['preflight', 'database', 'initialize', 'migrations', ...families, 'record'] as SetupStep[]) {
        emit({ type: 'step', step: id, verified: true })
      }
      phase = 'succeeded'; return
    }
    if (!snapshot.installAvailable || !target) throw new SetupRefusal()
    // This is always a new check in a new worker, with its live maintenance lock already held.
    await target.recheck()
    emit({ type: 'step', step: 'preflight', verified: true })
    await step('database', () => target!.create())
    await step('initialize', () => target!.initialize())
    await step('migrations', () => target!.verifyMigrations())
    for (const family of families) {
      if (family === 'opencode') throw new SetupRefusal()
      await step(family, async () => {
        await target!.recheck()
        let alreadyVerified = false
        try { await ports.inspectClient(config.rootDir, family, true); alreadyVerified = true } catch { /* configure only after fresh input inspection */ }
        if (!alreadyVerified) await ports.configureClient(config.rootDir, family)
        await ports.inspectClient(config.rootDir, family, true)
        await target!.recheck()
      })
    }
    await step('record', async () => {
      // Re-read every selected client and migrations immediately before recording, never rely on flags.
      for (const family of families) await ports.inspectClient(config.rootDir, family as SkillFamily, true)
      await target!.finish(config.version)
    })
    phase = 'succeeded'
  } catch (error) { phase = error instanceof SetupCancelled ? 'cancelled' : 'failed' }
  finally {
    try { await target?.close() } catch { phase = 'failed' }
    emit({ type: 'end', phase })
  }
}

// Dedicated build entry only; importing this module as fixture source never starts the worker.
if (basename(process.argv[1] || '') === 'setup-worker.js' && process.send) {
  let started = false
  let cancelled = false
  const startup = setTimeout(() => { process.exitCode = 1; process.disconnect?.() }, 5000)
  process.on('disconnect', () => { cancelled = true })
  process.on('message', raw => {
    if (!raw || typeof raw !== 'object') return
    const value = raw as Record<string, any>
    if (value.type === 'cancel') { cancelled = true; return }
    if (started || value.type !== 'start') return
    started = true; clearTimeout(startup)
    const [mode, ...families] = process.argv.slice(2)
    const config = value.config as WorkerConfig
    if (!['check', 'install'].includes(mode) || families.length > 4 || new Set(families).size !== families.length ||
      !families.every(family => SETUP_FAMILIES.includes(family as SetupFamily)) || !config ||
      typeof config.rootDir !== 'string' || !isAbsolute(config.rootDir) || typeof config.dataDir !== 'string' || !isAbsolute(config.dataDir) ||
      typeof config.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(config.version)) {
      process.exitCode = 1; process.disconnect?.(); return
    }
    const emit = (event: WorkerEvent) => {
      if (process.connected) process.send?.(event)
    }
    void runSetup(mode as 'check' | 'install', families as SetupFamily[], config, emit, () => cancelled).then(() => {
      if (process.connected) process.disconnect?.()
    }).catch(() => { process.exitCode = 1; process.disconnect?.() })
  })
}
