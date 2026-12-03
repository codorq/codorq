import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type pg from 'pg'
import { MemoryDb } from '../src/db/index.js'
import { openAdmittedDatabase } from '../src/core/credentials/ordinary-app-admission.js'
import { ProcessAdmission } from '../src/core/credentials/process-admission.js'
import { acquireCoreMaintenanceLease, CORE_ADMISSION_LOCK_KEY } from '../src/core/credentials/admission-lock.js'
import { acquireOrdinaryAdmission, acquireOrdinaryMaintenance } from '../src/core/credentials/process-admission-host.js'
import { buildTestMemoryConfig, partialMemoryConfig } from './support/memory-db.js'

// One database-wide advisory lock, as PostgreSQL holds it: any number of shared holders
// (ordinary contexts) or one exclusive holder (installation maintenance), never both.
function lockServer() {
  let shared = 0
  let exclusive = false
  const clients: (EventEmitter & { ended: boolean; mode?: 'shared' | 'exclusive' })[] = []
  const factory = async (onLoss: (error: Error) => void) => {
    const client = Object.assign(new EventEmitter(), { ended: false, mode: undefined as 'shared' | 'exclusive' | undefined })
    client.on('error', onLoss)
    client.on('end', () => onLoss(new Error('connection ended')))
    clients.push(client)
    return Object.assign(client, {
      query: async (sql: string, values: number[]) => {
        assert.deepEqual(values.slice(0, 2), [...CORE_ADMISSION_LOCK_KEY])
        if (sql.includes('pg_try_advisory_lock')) {
          const wantsShared = sql.includes('_shared')
          const locked = !exclusive && (wantsShared || shared === 0)
          if (locked) { client.mode = wantsShared ? 'shared' : 'exclusive'; if (wantsShared) shared++; else exclusive = true }
          return { rows: [{ locked, backendPid: 4242 }] }
        }
        assert.match(sql, /pg_advisory_unlock/)
        if (client.mode === 'shared') shared--
        else if (client.mode === 'exclusive') exclusive = false
        client.mode = undefined
        return { rows: [{ unlocked: true }] }
      },
      end: async () => { client.ended = true; client.emit('end') }
    }) as unknown as pg.Client
  }
  return { factory, clients, holders: () => ({ shared, exclusive }) }
}

function context(server: ReturnType<typeof lockServer>, owner = new ProcessAdmission(), target = 'db-a',
  root = mkdtempSync(join(tmpdir(), 'ordinary-admission-'))) {
  const dbFile = join(root, `memory-${Math.random().toString(36).slice(2)}.db`)
  const admissionConfig = partialMemoryConfig({ dataDir: root, dbEngine: 'postgres', postgres: { host: 'unused', database: 'unused' } })
  const dbConfig = partialMemoryConfig({ dataDir: root, dbEngine: 'sqlite', dbPath: dbFile })
  const acquire = async (guard: () => void | Promise<void>) => {
    await owner.acquire({ dataDir: root, engine: 'postgres', target }, server.factory, guard)
    return owner
  }
  return { root, owner, dbPath: dbConfig.dbPath, acquire, open: (createDb = () => new MemoryDb(dbConfig)) => openAdmittedDatabase(admissionConfig, createDb, acquire) }
}

async function maintenanceRefused(server: ReturnType<typeof lockServer>): Promise<boolean> {
  try {
    const lease = await acquireCoreMaintenanceLease(server.factory, () => {})
    await lease.release()
    return false
  } catch (error) {
    assert.match(String(error), /core_auth_maintenance_in_progress/)
    return true
  }
}

test('the shared lease is held before the database exists, and a refused lease creates no database', async () => {
  const server = lockServer()
  const ctx = context(server)
  let heldWhenCreated: unknown
  const { db } = await ctx.open(() => { heldWhenCreated = server.holders(); return new MemoryDb(partialMemoryConfig({ dataDir: ctx.root, dbEngine: 'sqlite', dbPath: ctx.dbPath })) })
  assert.deepEqual(heldWhenCreated, { shared: 1, exclusive: false })
  await db.close()

  const maintenance = await acquireCoreMaintenanceLease(server.factory, () => {})
  const refused = context(server)
  let created = false
  await assert.rejects(refused.open(() => { created = true; return new MemoryDb(partialMemoryConfig({ dataDir: refused.root, dbEngine: 'sqlite', dbPath: refused.dbPath })) }), /core_auth_maintenance_in_progress/)
  assert.equal(created, false)
  assert.equal(existsSync(refused.dbPath), false)
  await maintenance.release()
})

test('contexts in one process share one lease, released only when the last database closes', async () => {
  const server = lockServer()
  const owner = new ProcessAdmission()
  const root = mkdtempSync(join(tmpdir(), 'ordinary-admission-shared-'))
  const first = await context(server, owner, 'db-a', root).open()
  const second = await context(server, owner, 'db-a', root).open()
  assert.equal(server.clients.length, 1, 'one admission connection for the process')
  assert.equal(await maintenanceRefused(server), true)

  await first.db.close()
  assert.equal(await maintenanceRefused(server), true, 'the second context still holds the lease')
  await second.db.close()
  assert.deepEqual(server.holders(), { shared: 0, exclusive: false })
  assert.equal(server.clients[0].ended, true)
  assert.equal(await maintenanceRefused(server), false)

  const third = await context(server, owner, 'db-a', root).open()
  assert.equal(server.clients.filter(client => !client.ended).length, 1, 'a later context takes a fresh lease')
  await third.db.close()
})

test('a database that cannot be created releases the lease and reports the original failure', async () => {
  const server = lockServer()
  const ctx = context(server)
  await assert.rejects(ctx.open(() => { throw new Error('database construction failed') }), /database construction failed/)
  assert.deepEqual(server.holders(), { shared: 0, exclusive: false })
  assert.equal(server.clients[0].ended, true)
  assert.equal(await maintenanceRefused(server), false)
})

test('losing the lease closes the database and no new context opens without admission', async () => {
  const server = lockServer()
  const ctx = context(server)
  const { db } = await ctx.open()
  await db.init()
  const closedByLoss = new Promise<void>(resolve => db.onClose(async () => resolve()))
  server.clients[0].emit('error', new Error('admission connection reset'))
  await Promise.race([closedByLoss, new Promise((_, reject) => setTimeout(() => reject(new Error('the database stayed open after admission loss')), 2000))])
  assert.throws(() => db.getAdapter().requireSqlite().prepare('SELECT 1').get(), /not open/)
  await assert.rejects(context(server, ctx.owner, 'db-a', ctx.root).open(), /core_auth_admission_lost/)
})

test('a different database target fails closed without disturbing the open context', async () => {
  const server = lockServer()
  const owner = new ProcessAdmission()
  const open = await context(server, owner, 'db-a').open()
  await open.db.init()
  let created = false
  await assert.rejects(context(server, owner, 'db-b').open(() => { created = true; return new MemoryDb(partialMemoryConfig({ dbEngine: 'sqlite', dbPath: ':memory:', dataDir: '/unused' })) }), /core_auth_admission_domain_mismatch/)
  assert.equal(created, false)
  assert.equal((open.db.getAdapter().requireSqlite().prepare('SELECT 1 AS one').get() as { one: number }).one, 1)
  assert.equal(await maintenanceRefused(server), true)
  await open.db.close()
  assert.equal(await maintenanceRefused(server), false)
})

test('SQLite contexts take no lease through the ordinary host path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ordinary-admission-sqlite-'))
  const config = partialMemoryConfig({ dataDir: root, dbEngine: 'sqlite', dbPath: join(root, 'memory.db') })
  const { db } = await openAdmittedDatabase(config, () => new MemoryDb(config))
  await db.init()
  assert.equal(existsSync(join(root, 'memory.db')), true)
  await db.close()
})

test('a database closes once; later closes share it and close hooks run once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memory-db-close-'))
  const db = new MemoryDb(partialMemoryConfig({ dataDir: root, dbEngine: 'sqlite', dbPath: join(root, 'memory.db') }))
  let hooks = 0
  db.onClose(async () => { hooks++ })
  const first = db.close()
  assert.equal(db.close(), first)
  await first
  assert.equal(hooks, 1)
  assert.throws(() => db.onClose(async () => {}), /memory_db_closed/)
})

// Real PostgreSQL: runs in the disposable CI database (skipped locally by the postgres name pattern).
test('postgres: an ordinary context holds the real shared admission lock until its database closes', async () => {
  const config = buildTestMemoryConfig({ dbEngine: 'postgres' })
  const root = mkdtempSync(join(tmpdir(), 'ordinary-admission-pg-'))
  const dbConfig = partialMemoryConfig({ dataDir: root, dbEngine: 'sqlite', dbPath: join(root, 'memory.db') })
  const admissionConfig = { ...config, dataDir: root }
  const maintenanceRefusedReal = async () => {
    try {
      const lease = await acquireOrdinaryMaintenance(admissionConfig, () => {})
      await lease?.release()
      return false
    } catch (error) {
      assert.match(String(error), /core_auth_maintenance_in_progress/)
      return true
    }
  }
  const { db } = await openAdmittedDatabase(admissionConfig, () => new MemoryDb(dbConfig))
  try {
    assert.equal(await maintenanceRefusedReal(), true)
  } finally {
    await db.close()
  }
  assert.equal(await maintenanceRefusedReal(), false)

  const maintenance = await acquireOrdinaryMaintenance(admissionConfig, () => {})
  try {
    let created = false
    await assert.rejects(openAdmittedDatabase(admissionConfig, () => { created = true; return new MemoryDb(dbConfig) },
      guard => acquireOrdinaryAdmission(admissionConfig, guard)), /core_auth_maintenance_in_progress/)
    assert.equal(created, false)
  } finally {
    await maintenance?.release()
  }
})
