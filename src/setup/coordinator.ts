import { fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { parseWorkerEvent, type SetupFamily, type SetupProgress, type SetupSnapshot } from './contracts.js'

export interface WorkerConfig { rootDir: string; dataDir: string; version: string }
export type WorkerLaunch = (mode: 'check' | 'install', families: SetupFamily[], config: WorkerConfig) => ChildProcess
const RESULT_MESSAGES = {
  running: 'Setup is checking or applying the current step.',
  succeeded: 'All selected setup steps were verified. The installation version was recorded last.',
  failed: 'Setup stopped. Check prerequisites and private configuration, then retry. Earlier verified steps remain; no rollback was performed.',
  cancelled: 'Setup stopped at a step boundary. Completed changes remain; no rollback was performed.'
}
/** No child exists until an explicit action. This module never imports the worker closure. */
export const launchSetupWorker: WorkerLaunch = (mode, families, config) => {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['HOME', 'USERPROFILE', 'SYSTEMROOT', 'PATH', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'USERNAME',
    'CODORQ_PG_URL', 'CODORQ_PG_HOST', 'CODORQ_PG_PORT', 'CODORQ_PG_USER', 'CODORQ_PG_PASSWORD',
    'CODORQ_PG_DATABASE', 'CODORQ_PG_SCHEMA', 'CODORQ_PG_SSL', 'CODORQ_PG_SSL_REJECT_UNAUTHORIZED', 'CODORQ_PG_FTS_CONFIG']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const child = fork(resolve(config.rootDir, 'dist', 'setup-worker.js'), [mode, ...families], {
    execPath: process.execPath, execArgv: [], cwd: config.rootDir, env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json'
  })
  child.once('spawn', () => { if (child.connected) child.send({ type: 'start', config }) })
  return child
}

export function createSetupCoordinator(config: WorkerConfig, launch: WorkerLaunch = launchSetupWorker) {
  const runs = new Map<string, SetupProgress>()
  let lastInstallId: string | null = null
  let active: { id: string; child: ChildProcess; finished: Promise<void> } | null = null
  function start(mode: 'check' | 'install', families: SetupFamily[]): SetupProgress | null {
    if (active || runs.size >= 32) return null
    const progress: SetupProgress = { id: randomUUID(), phase: 'running', current: null, verified: [],
      message: RESULT_MESSAGES.running, snapshot: null }
    runs.set(progress.id, progress)
    if (mode === 'install') lastInstallId = progress.id
    let child: ChildProcess
    try { child = launch(mode, families, config) } catch {
      progress.phase = 'failed'; progress.message = RESULT_MESSAGES.failed
      return structuredClone(progress)
    }
    let resolveFinished!: () => void
    const finished = new Promise<void>(resolve => { resolveFinished = resolve })
    active = { id: progress.id, child, finished }
    let final: 'succeeded' | 'failed' | 'cancelled' | null = null
    let invalid = false
    const expected = ['preflight', 'database', 'initialize', 'migrations', ...families, 'record']
    const timer = setTimeout(() => { if (child.connected) child.send({ type: 'cancel' }) }, mode === 'check' ? 120_000 : 900_000)
    child.on('message', raw => {
      let event
      try { event = parseWorkerEvent(raw) } catch { event = null }
      if (!event || final) { invalid = true; return }
      if (event.type === 'snapshot') progress.snapshot = event.snapshot
      if (event.type === 'step') {
        progress.current = event.step
        if (event.verified) {
          if (event.step !== expected[progress.verified.length]) invalid = true
          else progress.verified.push(event.step)
        }
      }
      if (event.type === 'end') final = event.phase
    })
    child.once('error', () => { invalid = true })
    child.once('close', code => {
      clearTimeout(timer)
      const succeeded = code === 0 && !invalid && final === 'succeeded' &&
        (mode === 'check' ? progress.snapshot !== null : progress.verified.length === expected.length && progress.verified.includes('record'))
      progress.phase = succeeded ? 'succeeded' : final === 'cancelled' && !invalid ? 'cancelled' : 'failed'
      progress.message = mode === 'check' && succeeded ? 'Prerequisite inspection finished. No installation changes were made.' : RESULT_MESSAGES[progress.phase]
      if (progress.phase === 'succeeded') progress.current = null
      if (active?.id === progress.id) active = null
      resolveFinished()
    })
    return structuredClone(progress)
  }
  return {
    start,
    current: () => {
      const id = lastInstallId
      return id ? structuredClone(runs.get(id)!) : null
    },
    get: (id: string) => { const value = runs.get(id); return value ? structuredClone(value) : null },
    async check(families: SetupFamily[]): Promise<SetupSnapshot | null> {
      const run = start('check', families)
      if (!run) return null
      if (active?.id === run.id) await active.finished
      return runs.get(run.id)?.snapshot ?? null
    },
    cancel(id: string): boolean {
      if (active?.id !== id) return false
      if (active.child.connected) active.child.send({ type: 'cancel' })
      return true
    },
    async close() {
      if (!active) return
      const owned = active
      if (owned.child.connected) owned.child.send({ type: 'cancel' })
      await owned.finished
    }
  }
}
