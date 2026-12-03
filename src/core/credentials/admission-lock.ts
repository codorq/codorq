import type pg from 'pg'
import { assertOutsidePostgresTransaction } from '../../db/postgres-transaction-context.js'
import { currentCorePrincipal } from './execution-context.js'
import type { CoreQuiescenceLease } from './host-state.js'

// Fixed trusted database-wide key, deliberately shared across schemas. This
// conservatively serializes installations in one DB; no workspace/model key.
export const CORE_ADMISSION_LOCK_KEY = [1129271887, 1381056338] as const
export type CoreAdmissionConnectionFactory = (onConnectionLost: (error: Error) => void) => Promise<pg.Client>

// Constructor injection only: this module never imports/constructs runtime pg.
// The factory owns cleanup until successful handoff; the lease owns it afterward.
export function createCoreAdmissionConnectionFactory(construct: () => pg.Client): CoreAdmissionConnectionFactory {
  return async onConnectionLost => {
    assertHost()
    const client = construct()
    let lost = false
    let close: Promise<void> | undefined
    let rejectLoss!: (error: Error) => void
    const connectionLost = new Promise<never>((_resolve, reject) => { rejectLoss = reject })
    const notify = (error?: Error) => {
      if (lost) return
      lost = true
      const failure = error ?? new Error('core_auth_admission_connection_lost')
      rejectLoss(failure)
      onConnectionLost(failure)
    }
    client.on('error', notify)
    client.on('end', () => notify())
    try {
      // Listeners are installed synchronously before connect can emit or await.
      await Promise.race([Promise.resolve().then(() => client.connect()), connectionLost])
      assertHost()
      if (lost) throw new Error('core_auth_admission_connection_lost')
      return client // Same listeners/callback remain installed across handoff.
    } catch (error) {
      try { notify(error instanceof Error ? error : new Error('core_auth_admission_connect_failed')) }
      finally {
        close ??= Promise.resolve().then(() => client.end())
        try { await close } catch { /* Preserve the original connect failure. */ }
      }
      throw error
    }
  }
}
export interface CoreAdmissionLease {
  assertOpen(): void
  verifyHeld(): Promise<void>
  release(): Promise<void>
}
export interface CoreMaintenanceLease extends CoreQuiescenceLease {
  release(): Promise<void>
}

function assertHost(): void {
  assertOutsidePostgresTransaction()
  if (currentCorePrincipal()) throw new Error('core_auth_admission_context_refused')
}

async function acquire(factory: CoreAdmissionConnectionFactory, shared: boolean,
  onConnectionLost: (error: Error) => void): Promise<CoreAdmissionLease> {
  assertHost()
  let backendPid = 0
  let held = false
  let lost = false
  let closing = false
  let released: Promise<void> | undefined
  const loss = (error?: Error) => {
    if (closing || lost) return
    lost = true
    held = false // Connection loss is NOT process death or protocol drain.
    onConnectionLost(error ?? new Error('core_auth_admission_connection_lost'))
  }
  const client = await factory(loss) // Factory retains this loss callback before connect and after handoff.
  const assertOpen = () => {
    assertHost()
    if (!held || lost || closing) throw new Error('core_auth_admission_lease_closed')
  }
  const verifyHeld = async (): Promise<void> => {
    assertOpen()
    try {
      const result = await client.query(`SELECT pg_backend_pid() AS "backendPid", EXISTS (
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
          AND pid = pg_backend_pid() AND pid = $3::int
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND classid = $1::oid AND objid = $2::oid AND objsubid = 2 AND mode = $4
      ) AS held`, [...CORE_ADMISSION_LOCK_KEY, backendPid, shared ? 'ShareLock' : 'ExclusiveLock'])
      assertOpen()
      if (result.rows.length !== 1 || result.rows[0]?.backendPid !== backendPid || result.rows[0]?.held !== true) {
        throw new Error('core_auth_admission_lock_not_held')
      }
    } catch (error) {
      loss(error instanceof Error ? error : new Error('core_auth_admission_verification_failed'))
      throw error
    }
  }
  const release = (): Promise<void> => {
    assertHost()
    if (released) return released
    closing = true
    const unlock = held && !lost
    held = false
    released = (async () => {
      try {
        // Ordinary admission unrefs its idle client. After the app pool closes this may be the
        // process's last socket: keep UNLOCK and end alive so the caller can report its result.
        // Scripted clients without a native handle have no ref method.
        ;(client as unknown as { ref?: () => void }).ref?.()
        if (unlock) {
          const result = await client.query(`SELECT pg_advisory_unlock${shared ? '_shared' : ''}($1::int, $2::int) AS unlocked`, [...CORE_ADMISSION_LOCK_KEY])
          if (result.rows.length !== 1 || result.rows[0]?.unlocked !== true) throw new Error('core_auth_admission_unlock_refused')
        }
      } finally { await client.end() }
    })()
    return released
  }
  try {
    assertHost()
    const result = await client.query(`SELECT pg_try_advisory_lock${shared ? '_shared' : ''}($1::int, $2::int) AS locked, pg_backend_pid() AS "backendPid"`, [...CORE_ADMISSION_LOCK_KEY])
    assertHost()
    if (lost || result.rows.length !== 1 || result.rows[0]?.locked !== true || !Number.isSafeInteger(result.rows[0]?.backendPid) || result.rows[0].backendPid <= 0) throw new Error('core_auth_maintenance_in_progress')
    backendPid = result.rows[0].backendPid
    held = true
    assertOpen()
    return { assertOpen, verifyHeld, release }
  } catch (error) {
    await release()
    throw error
  }
}

export async function holdCoreAdmission(factory: CoreAdmissionConnectionFactory,
  beforeMarker: () => void | Promise<void>, onConnectionLost: (error: Error) => void): Promise<CoreAdmissionLease> {
  const lease = await acquire(factory, true, onConnectionLost)
  try {
    lease.assertOpen()
    await beforeMarker() // The admission lock precedes any marker/fence read.
    lease.assertOpen()
    return lease
  } catch (error) { await lease.release(); throw error }
}

export async function acquireCoreMaintenanceLease(factory: CoreAdmissionConnectionFactory,
  onConnectionLost: (error: Error) => void): Promise<CoreMaintenanceLease> {
  const lease = await acquire(factory, false, onConnectionLost)
  return { assertClosed: lease.verifyHeld, release: lease.release, finish: async () => { await lease.release() } }
}
