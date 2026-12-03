import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import type pg from 'pg'
import { assertPrivateDirectory, readPrivateCredential, writePrivateCredential } from '../core/credentials/private-files.js'
import { authenticatePrivateCoreEffectConsumer, PrivateCoreEffectUnverifiedError } from './core-effect-command.js'
import type { PrivateOperatorConfig } from '../core/credentials/private-issuer.js'
import { CoreChannelOutbox, type CoreJournalAck } from '../core/credentials/outbox.js'
import { assertCoreCredentialActivationReady } from '../core/credentials/activation.js'
import { assertOutsidePostgresTransaction } from '../db/postgres-transaction-context.js'

const ackSchema = z.object({ effectId: z.string().uuid(), contentHash: z.string().regex(/^[a-f0-9]{64}$/), persisted: z.literal(true), delivered: z.literal(false) }).strict()
type OwnedChild = Pick<ChildProcess, 'on' | 'once' | 'removeListener' | 'kill' | 'pid'>
export type CoreEffectWorkerLaunch = (executable: string, args: string[], options: SpawnOptions) => OwnedChild

export interface PrivateCoreEffectWorkerConfig {
  operator: PrivateOperatorConfig
  dataDir: string
  hostHomeDirectory: string
  startupFile: string
  attemptsDirectory: string
  nodeExecutable: string
  cliFile: string
  // The trusted launcher must verify the complete approved artifact, including
  // its imported chunks, minimum reader and descendant-free consumer path.
  // There is no permissive default and no global sender-death proof here.
  assertApprovedArtifact(): void
  timeoutMs?: number
  terminationGraceMs?: number
}

interface CloseReceipt { childClosed: boolean; code: number | null; signal: string | null; timedOut: boolean; errored: boolean }

function outside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
}

function acquireWorkerLock(directory: string): { release(): void; retain(): void } {
  const file = join(directory, '.effect-worker.lock')
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  const owned = fstatSync(fd)
  try {
    writeFileSync(fd, JSON.stringify({ operationId: randomUUID(), pid: process.pid }) + '\n')
    fsyncSync(fd)
  } catch (error) { closeSync(fd); throw error }
  const syncDirectory = () => {
    const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(directoryFd) } finally { closeSync(directoryFd) }
  }
  try { syncDirectory() } catch (error) { closeSync(fd); throw error }
  return {
    retain: () => closeSync(fd),
    release: () => {
      try {
        const current = lstatSync(file)
        if (!current.isFile() || current.isSymbolicLink() || current.dev !== owned.dev || current.ino !== owned.ino || current.uid !== owned.uid || current.nlink !== 1 || (current.mode & 0o777) !== 0o600) throw new Error()
        unlinkSync(file)
        syncDirectory()
      } finally { closeSync(fd) }
    }
  }
}

// Wait for close, not only exit: this observes the exact child and the stdio
// streams tracked by Node. Numeric inherited FDs may survive in descendants;
// this is never proof of descendant closure or a global quiescence lease.
// Only this exact newly spawned ChildProcess may be signalled.
function observeOwnedChild(child: OwnedChild, timeout: number, grace: number): Promise<CloseReceipt> {
  return new Promise(resolve => {
    let settled = false
    let timedOut = false
    let errored = false
    const timers: ReturnType<typeof setTimeout>[] = []
    const finish = (result: CloseReceipt) => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      child.removeListener('close', onClose)
      if (result.childClosed) child.removeListener('error', onError)
      else child.once('close', () => child.removeListener('error', onError))
      resolve(result)
    }
    const onClose = (code: number | null, signal: string | null) => finish({ childClosed: true, code, signal, timedOut, errored })
    const onError = () => { errored = true }
    child.once('close', onClose)
    child.on('error', onError)
    timers.push(setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch { errored = true }
      if (settled) return
      timers.push(setTimeout(() => {
        try { child.kill('SIGKILL') } catch { errored = true }
        if (settled) return
        timers.push(setTimeout(() => finish({ childClosed: false, code: null, signal: null, timedOut, errored }), grace))
      }, grace))
    }, timeout))
  })
}

// Internal host component, never a model tool. Construction does not activate
// the feature or start a child. Failed/successful exact attempt files are kept;
// this component never deletes paths or searches/kills foreign processes.
export class PrivateCoreEffectWorker {
  private accepting = true
  private retainedLock = false
  private active?: { child: OwnedChild; done: Promise<CloseReceipt> }
  constructor(private readonly config: PrivateCoreEffectWorkerConfig, private readonly launch: CoreEffectWorkerLaunch = spawn) {}

  async deliver(effectId: string): Promise<CoreJournalAck> {
    assertOutsidePostgresTransaction()
    if (!this.accepting || this.active || this.retainedLock || !z.string().uuid().safeParse(effectId).success) throw new PrivateCoreEffectUnverifiedError()
    const fds: number[] = []
    let lock: ReturnType<typeof acquireWorkerLock> | undefined
    let launchStarted = false
    let closeVerified = false
    let attemptDirectory: string | undefined
    try {
      const config = this.config
      const timeout = config.timeoutMs ?? 30_000
      const grace = config.terminationGraceMs ?? 2_000
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60_000 || !Number.isInteger(grace) || grace < 1 || grace > 5_000 ||
        [config.dataDir, config.hostHomeDirectory, config.startupFile, config.attemptsDirectory, config.nodeExecutable, config.cliFile].some(path => !isAbsolute(path))) throw new Error()
      config.assertApprovedArtifact()
      for (const directory of [config.hostHomeDirectory, config.attemptsDirectory, dirname(config.startupFile)]) {
        if (!outside(config.dataDir, directory) || !outside(directory, config.dataDir)) throw new Error()
      }
      for (const directory of [config.dataDir, config.hostHomeDirectory, config.attemptsDirectory]) assertPrivateDirectory(directory)
      authenticatePrivateCoreEffectConsumer(readPrivateCredential(config.startupFile), config.operator)
      // Never steal a stale/unknown holder's lock. Even a new parent instance
      // must await separately verified private operator recovery after a crash.
      lock = acquireWorkerLock(config.attemptsDirectory)
      attemptDirectory = mkdtempSync(join(config.attemptsDirectory, 'effect-'))
      assertPrivateDirectory(attemptDirectory)
      const effectFile = join(attemptDirectory, 'effect.json')
      const receiptFile = join(attemptDirectory, 'receipt.json')
      writePrivateCredential(effectFile, { effectId })
      fds.push(openSync(config.startupFile, constants.O_RDONLY | constants.O_NOFOLLOW))
      fds.push(openSync(effectFile, constants.O_RDONLY | constants.O_NOFOLLOW))
      fds.push(openSync(receiptFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600))
      // The authority file was authenticated before opening these handles. The
      // child independently rechecks owner/mode/content before opening SQL.
      for (const fd of fds) {
        const stat = fstatSync(fd)
        if (!process.getuid || !stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) throw new Error()
      }
      config.assertApprovedArtifact()
      launchStarted = true
      const child = this.launch(config.nodeExecutable, [config.cliFile, 'core-effect-consume', '--request-fd', '3', '--effect-fd', '4', '--receipt-fd', '5'], {
        cwd: config.hostHomeDirectory, shell: false, detached: false,
        // No inherited TMUX, NODE_OPTIONS, loader/preload variables, raw secret
        // or arbitrary parent env. Complete explicit database configuration is
        // authenticated through the private startup FD, never ambient defaults.
        env: { HOME: config.hostHomeDirectory, TMPDIR: attemptDirectory, CODORQ_DIR: config.dataDir, LANG: 'C', NODE_ENV: 'production' },
        stdio: ['ignore', 'ignore', 'ignore', ...fds]
      })
      const done = observeOwnedChild(child, timeout, grace)
      const active = { child, done }
      this.active = active
      // A late close releases only this exact child. Unknown closure remains a
      // refusal for subsequent delivery until the actual close event arrives.
      child.once('close', () => { if (this.active === active) this.active = undefined })
      let parentFdsClosed = true
      for (const fd of fds.splice(0)) { try { closeSync(fd) } catch { parentFdsClosed = false } }
      const closed = await done
      closeVerified = closed.childClosed
      writePrivateCredential(join(attemptDirectory, 'resource.json'), { effectId, pid: child.pid ?? null, parentFdsClosed, ...closed, evidenceScope: 'exact-child', descendantClosure: 'unverified' })
      if (!this.accepting || !parentFdsClosed || !closed.childClosed || closed.timedOut || closed.errored || closed.code !== 0 || closed.signal !== null) throw new Error()
      const ack = ackSchema.parse(readPrivateCredential(receiptFile, 1024))
      if (ack.effectId !== effectId) throw new Error()
      return ack
    } catch {
      // No raw launcher/SQL/path/credential diagnostics. Existing attempt files
      // and the explicit close receipt remain available to the private operator.
      throw new PrivateCoreEffectUnverifiedError()
    } finally {
      for (const fd of fds) { try { closeSync(fd) } catch { /* Exact owned handles only. */ } }
      if (lock) {
        try {
          if (!launchStarted || closeVerified) lock.release()
          else { this.retainedLock = true; lock.retain() }
        } catch { this.retainedLock = true; throw new PrivateCoreEffectUnverifiedError() }
      }
    }
  }

  async close(): Promise<void> {
    assertOutsidePostgresTransaction()
    this.accepting = false
    const active = this.active
    if (!active) { if (this.retainedLock) throw new PrivateCoreEffectUnverifiedError(); return }
    try { active.child.kill('SIGTERM') } catch { /* Still await the exact close evidence. */ }
    await active.done
    if (this.active || this.retainedLock) throw new PrivateCoreEffectUnverifiedError()
  }
}

export function createPrivateCoreEffectWorker(config: PrivateCoreEffectWorkerConfig): PrivateCoreEffectWorker {
  // This production entry remains unavailable until the complete trusted
  // launcher/old-reader drain and full security/QA gates have been implemented.
  assertCoreCredentialActivationReady()
  return new PrivateCoreEffectWorker(config)
}

export function createPrivateCoreEffectDrain(pool: pg.Pool, config: PrivateCoreEffectWorkerConfig): { drainOne: CoreChannelOutbox['drainOne']; close(): Promise<void> } {
  const worker = createPrivateCoreEffectWorker(config)
  const outbox = new CoreChannelOutbox(pool, config.operator.installationId, effectId => worker.deliver(effectId))
  return { drainOne: effectId => outbox.drainOne(effectId), close: () => worker.close() }
}
