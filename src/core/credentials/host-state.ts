import { coreHostRequestSchema, type CoreHostRequest } from './core-host-request.js'
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import type pg from 'pg'
import { z } from 'zod'
import { credentialDigest } from './authority.js'
import { assertPrivateDirectory, createPrivateDirectory, readPrivateCredential, writePrivateCredential } from './private-files.js'
import { CORE_CREDENTIAL_SCHEMA } from './postgres-store.js'
import { assertOutsidePostgresTransaction } from '../../db/postgres-transaction-context.js'

const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const identity = z.string().min(1).max(200)
const stateSchema = z.object({ format: z.literal(1), minimumReader: z.literal(1), installationId: identity, generation, requireCredentials: z.boolean(), status: z.enum(['active', 'pending']) }).strict()
export type CoreHostState = z.infer<typeof stateSchema>

export interface CoreHostProvisioningConfig {
  installationId: string
  capabilityHash: string
  dataDir: string
  // Provisioned out of band, outside both data-directory and DB backups.
  hostFenceFile: string
}

// Trusted host lease for supported credential-aware admission only. A shared
// PostgreSQL lock must precede marker reads; maintenance owns the exclusive lock.
// Old binaries/raw SQL that skip admission are outside containment: operator
// must stop processes and use only compatible builds. Protocol/inflight drain
// and startup assembly remain separate unresolved gates; a lock is not drain.
// A JSON request, file flag or count supplied by an agent cannot supply a lease.
export interface CoreQuiescenceLease {
  assertClosed(): void | Promise<void>
  finish(admission: 'marker-aware-only' | 'closed'): Promise<void>
}
export interface CoreHostProvisioningPorts {
  acquireQuiescence(): Promise<CoreQuiescenceLease>
  openRegistry(): Promise<{ pool: pg.Pool; close(): Promise<void> }>
}

export class CoreHostRepairRequiredError extends Error {
  constructor() { super('core_auth_private_repair_required') }
}

export function authenticateCoreHostRequest(raw: unknown, config: Pick<CoreHostProvisioningConfig, 'installationId' | 'capabilityHash'>): CoreHostRequest {
  const parsed = coreHostRequestSchema.safeParse(raw)
  if (!parsed.success || parsed.data.installationId !== config.installationId || !/^[a-f0-9]{64}$/.test(config.capabilityHash) || !timingSafeEqual(Buffer.from(credentialDigest(parsed.data.capability), 'hex'), Buffer.from(config.capabilityHash, 'hex'))) throw new CoreHostRepairRequiredError()
  return parsed.data
}

function outside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
}

export function assertIndependentCoreHostPath(config: CoreHostProvisioningConfig): void {
  if (!isAbsolute(config.dataDir) || !isAbsolute(config.hostFenceFile) || !outside(config.dataDir, config.hostFenceFile) || !outside(dirname(config.hostFenceFile), config.dataDir)) throw new CoreHostRepairRequiredError()
  // These owner-only, non-symlink directories make lexical containment checks
  // meaningful. The trusted installation backup policy must exclude host state.
  assertPrivateDirectory(config.dataDir)
  assertPrivateDirectory(dirname(config.hostFenceFile))
}

export function readCoreHostState(file: string, installationId: string): CoreHostState {
  try {
    const state = stateSchema.parse(readPrivateCredential(file))
    if (state.installationId !== installationId) throw new Error()
    return state
  } catch { throw new CoreHostRepairRequiredError() }
}

export function readActiveCoreHostGeneration(file: string, installationId: string): number {
  const state = readCoreHostState(file, installationId)
  if (state.status !== 'active') throw new CoreHostRepairRequiredError()
  return state.generation
}

function missing(file: string): boolean {
  try { lstatSync(file); return false } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

// Exclusive, owner-private operation lock; never steal or remove a stale lock.
// A crashed holder requires separately verified operator recovery. Cleanup only
// removes this invocation's exact inode; an unexpected replacement is retained.
function acquireHostLock(config: CoreHostProvisioningConfig): { assertOwned(): void; release(): void } {
  const file = join(dirname(config.hostFenceFile), '.core-auth-operation.lock')
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  const owned = fstatSync(fd)
  try { writeFileSync(fd, JSON.stringify({ operationId: randomUUID(), pid: process.pid }) + '\n'); fsyncSync(fd); syncDirectory(dirname(file)) }
  finally { closeSync(fd) }
  const assertOwned = () => {
    const current = lstatSync(file)
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== owned.dev || current.ino !== owned.ino || current.nlink !== 1 || current.uid !== owned.uid || (current.mode & 0o777) !== 0o600) throw new CoreHostRepairRequiredError()
  }
  return { assertOwned, release: () => { assertOwned(); unlinkSync(file); syncDirectory(dirname(file)) } }
}

// Private, explicitly invoked source port, NOT a startup migration or an enabled
// provisioning command. No default supervisor is supplied. Activation remains
// blocked until the native trusted-launch/min-reader gate supplies a real lease.
export class PrivateCoreHostProvisioner {
  constructor(private readonly config: CoreHostProvisioningConfig, private readonly ports: CoreHostProvisioningPorts) {}

  async execute(raw: unknown): Promise<{ operation: string; generation: number; state: 'active' }> {
    assertOutsidePostgresTransaction()
    // Authenticate before any lock, admission action, pending write or DB open.
    const request = authenticateCoreHostRequest(raw, this.config)
    let lock: ReturnType<typeof acquireHostLock>
    try { assertIndependentCoreHostPath(this.config); lock = acquireHostLock(this.config) }
    catch { throw new CoreHostRepairRequiredError() }
    let lease: CoreQuiescenceLease | undefined
    let backend: Awaited<ReturnType<CoreHostProvisioningPorts['openRegistry']>> | undefined
    let client: pg.PoolClient | undefined
    let transaction = false
    let poisoned = false
    let success = false
    let next = 0
    let pending: CoreHostState | undefined
    try {
      lease = await this.ports.acquireQuiescence()
      await lease.assertClosed()
      lock.assertOwned()
      const { operation } = request
      const prior = missing(this.config.hostFenceFile) ? null : readCoreHostState(this.config.hostFenceFile, this.config.installationId)
      if (operation === 'initialize' ? prior !== null : !prior || operation === 'revoke-installation' && prior.status !== 'active') throw new CoreHostRepairRequiredError()
      const authDirectory = join(this.config.dataDir, 'core-auth')
      createPrivateDirectory(authDirectory)
      const marker = join(authDirectory, 'reader.json')
      let requireCredentials = prior?.requireCredentials === true
      if (!missing(marker)) {
        const current = z.object({ format: z.literal(1), minimumReader: z.literal(1), requireCredentials: z.boolean(), installationId: identity, hostFenceFile: z.string() }).strict().parse(readPrivateCredential(marker))
        if (operation === 'initialize' || current.installationId !== this.config.installationId || current.hostFenceFile !== this.config.hostFenceFile) throw new CoreHostRepairRequiredError()
        requireCredentials ||= current.requireCredentials
      }
      const writeState = (status: CoreHostState['status'], value: number) => {
        pending = { format: 1, minimumReader: 1, installationId: this.config.installationId, generation: value, requireCredentials, status: 'pending' }
        writePrivateCredential(this.config.hostFenceFile, { ...pending, status })
      }
      // Pending is durable BEFORE opening or changing a restored registry. Both
      // ordinary readers and issuer paths must refuse it; only this authenticated
      // recovery port may inspect mismatching state. Never restore the old file.
      writeState('pending', prior?.generation ?? 1)
      writePrivateCredential(marker, { format: 1, minimumReader: 1, requireCredentials, installationId: this.config.installationId, hostFenceFile: this.config.hostFenceFile })
      backend = await this.ports.openRegistry()
      client = await backend.pool.connect()
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      transaction = true
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`core-auth-provision:${this.config.installationId}`])
      const present = (await client.query("SELECT to_regclass('core_auth_installations') AS registry")).rows[0]?.registry
      const row = present ? (await client.query('SELECT format, minimum_reader, restore_generation, require_credentials FROM core_auth_installations WHERE id = $1 FOR UPDATE', [this.config.installationId])).rows[0] : null
      if (row && (row.format !== 1 || row.minimum_reader !== 1 || !Number.isSafeInteger(Number(row.restore_generation)) || Number(row.restore_generation) < 1 || typeof row.require_credentials !== 'boolean')) throw new CoreHostRepairRequiredError()
      if ((operation === 'initialize' && row) || (operation === 'revoke-installation' && (!row || Number(row.restore_generation) !== prior!.generation))) throw new CoreHostRepairRequiredError()
      next = operation === 'initialize' ? 1 : Math.max(prior!.generation, row ? Number(row.restore_generation) : 0) + 1
      if (!Number.isSafeInteger(next)) throw new CoreHostRepairRequiredError()
      await lease.assertClosed()
      lock.assertOwned()
      // Keep required-auth monotonic even when restoring metadata from an older
      // backup. This dark build still refuses to start required-auth readers.
      requireCredentials ||= row?.require_credentials === true
      writeState('pending', next)
      writePrivateCredential(marker, { format: 1, minimumReader: 1, requireCredentials, installationId: this.config.installationId, hostFenceFile: this.config.hostFenceFile })
      if (!present || operation === 'initialize' || operation === 'recover-installation') await client.query(CORE_CREDENTIAL_SCHEMA)
      if (row) {
        const changed = await client.query('UPDATE core_auth_installations SET restore_generation = $2, require_credentials = $3 WHERE id = $1 AND restore_generation = $4 RETURNING id', [this.config.installationId, next, requireCredentials, row.restore_generation])
        if (changed.rowCount !== 1) throw new CoreHostRepairRequiredError()
      } else {
        await client.query('INSERT INTO core_auth_installations (id, format, minimum_reader, require_credentials, restore_generation) VALUES ($1, 1, 1, $2, $3)', [this.config.installationId, requireCredentials, next])
      }
      await client.query('INSERT INTO core_auth_audit (installation_id, event) VALUES ($1, $2::jsonb)', [this.config.installationId, JSON.stringify({ action: operation, generation: next, at: Date.now() })])
      await client.query('COMMIT')
      transaction = false
      // No old adapter may reopen in the gap between DB commit and file flush.
      await lease.assertClosed()
      lock.assertOwned()
      writeState('active', next)
      success = true
      return { operation, generation: next, state: 'active' }
    } catch {
      // Pending stays on disk on rollback, lost COMMIT ACK or activation error.
      // A retry always chooses max(host, DB)+1, invalidating all restored grants.
      if (pending) { try { writePrivateCredential(this.config.hostFenceFile, pending) } catch { /* Keep admission closed even if private storage is unavailable. */ } }
      throw new CoreHostRepairRequiredError()
    } finally {
      try {
        if (transaction && client) { try { await client.query('ROLLBACK') } catch { poisoned = true } }
        client?.release(poisoned)
        await backend?.close()
      } catch {
        success = false
        if (pending) { try { writePrivateCredential(this.config.hostFenceFile, pending) } catch { /* No success/admission on uncertain storage. */ } }
        throw new CoreHostRepairRequiredError()
      } finally {
        try {
          try { lock.assertOwned() } catch { success = false }
          await lease?.finish(success ? 'marker-aware-only' : 'closed')
          if (!success && pending?.status === 'pending') {
            // The caller must not get an active receipt after ownership loss.
            // Normal failed paths already throw; this also catches a lost lock
            // discovered after a successful DB/file commit.
            lock.assertOwned()
          }
        }
        catch {
          if (pending) { try { writePrivateCredential(this.config.hostFenceFile, pending) } catch { /* Preserve fail-closed admission. */ } }
          throw new CoreHostRepairRequiredError()
        } finally {
          try { lock.release() } catch { throw new CoreHostRepairRequiredError() }
        }
      }
    }
  }
}
