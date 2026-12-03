import { admissionClientConfig } from './postgres-client-config.js'
export { admissionClientConfig } from './postgres-client-config.js'
import pg from 'pg'
import { createHash } from 'node:crypto'
import type { MemoryConfig } from '../../config.js'
import { acquireCoreMaintenanceLease, createCoreAdmissionConnectionFactory } from './admission-lock.js'
import { ProcessAdmission } from './process-admission.js'

// Only ordinary trusted configuration reaches this module. Pure tests do not
// import it. Exactly the connection settings used by MemoryDb/PostgresAdapter.
export const ordinaryProcessAdmission = new ProcessAdmission()
export async function acquireOrdinaryAdmission(config: Pick<MemoryConfig, 'dataDir' | 'dbEngine' | 'postgres'>, beforeMarker: () => void | Promise<void>) {
  if (config.dbEngine !== 'postgres') {
    await ordinaryProcessAdmission.acquire({ dataDir: config.dataDir, engine: config.dbEngine, target: 'sqlite-legacy' }, async () => { throw new Error('unexpected_sqlite_admission') }, beforeMarker)
    return ordinaryProcessAdmission
  }
  const connection = admissionClientConfig(config.postgres)
  const target = createHash('sha256').update(JSON.stringify(connection)).digest('hex')
  const clients: pg.Client[] = []
  try {
    await ordinaryProcessAdmission.acquire({ dataDir: config.dataDir, engine: config.dbEngine, target },
      createCoreAdmissionConnectionFactory(() => { const client = new pg.Client(connection); clients.push(client); return client }), beforeMarker)
  } finally {
    // The lease must not keep a finished command alive: a serving process stays up through its own
    // listeners, and process exit ends the session, which frees the advisory lock. Unreferencing
    // only after admission settles keeps a fresh process, which has no other handle yet, alive
    // through connect and the shared lock query (task e04f67cf). By then any TLS upgrade is done,
    // so the socket that is unreferenced is the one actually in use.
    for (const client of clients) (client as unknown as { unref(): void }).unref()
  }
  return ordinaryProcessAdmission
}


// Same configured DB target as ordinary admission; never takes a shared hold.
export async function acquireOrdinaryMaintenance(config: Pick<MemoryConfig, 'dbEngine' | 'postgres'>, onLost: (error: Error) => void) {
  if (config.dbEngine !== 'postgres') return undefined
  return acquireCoreMaintenanceLease(
    createCoreAdmissionConnectionFactory(() => new pg.Client(admissionClientConfig(config.postgres))), onLost)
}
