import type { MemoryConfig } from '../../config.js'
import type { MemoryDb } from '../../db/index.js'
import { beginOrdinaryAdmission } from './ordinary-entrypoint-admission.js'
import { acquireOrdinaryAdmission } from './process-admission-host.js'
import type { ProcessAdmission } from './process-admission.js'

export type OrdinaryAdmissionAcquire = (guard: () => void | Promise<void>) => Promise<ProcessAdmission>

// An ordinary app context holds the shared PostgreSQL admission lease for exactly as long as its
// database is open, so installation maintenance (the exclusive side of the same lock) never runs
// under live work. The lease is held before the database exists. Closing the database releases
// this context's share; losing the lease closes the database, so no further work runs without it.
// SQLite acquires nothing.
export async function openAdmittedDatabase<T extends Pick<MemoryDb, 'close' | 'onClose'>>(
  config: Pick<MemoryConfig, 'dataDir' | 'dbEngine' | 'postgres'>,
  createDb: () => T,
  acquire: OrdinaryAdmissionAcquire = guard => acquireOrdinaryAdmission(config, guard)
): Promise<{ db: T; admission: ProcessAdmission }> {
  const { admission, setup } = await beginOrdinaryAdmission({
    dataDir: config.dataDir, engine: config.dbEngine, acquire, guard: () => {}
  })
  let db: T
  try {
    db = createDb()
  } catch (error) {
    await setup.close()
    throw error
  }
  let unsubscribe = () => {}
  db.onClose(async () => {
    unsubscribe()
    await setup.close()
  })
  unsubscribe = admission.onLost(() => { db.close().catch(() => {}) })
  try {
    setup.check()
  } catch (error) {
    await db.close().catch(() => {})
    throw error
  }
  return { db, admission }
}
