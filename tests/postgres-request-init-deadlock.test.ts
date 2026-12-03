import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import type { MemoryDb } from '../src/db/index.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// The web server builds a MemoryService, and calls init, for every request. On Postgres that
// re-ran the whole schema script, whose trigger DDL takes AccessExclusiveLock on tasks and then on
// agent_instances in one implicit transaction, and it ran the startup sweeps, which UPDATE
// agent_instances. A concurrent GET reading agent_instances and then tasks formed a lock cycle and
// Postgres answered 'deadlock detected' (task d8d2d4e4, seen on the production database on
// 2026-09-28). These tests pin that a request's init takes no lock and writes nothing.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }

async function postgresDb(t: TestContext): Promise<MemoryDb | null> {
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors: any[] = error instanceof Error && 'errors' in error && Array.isArray(error.errors) ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return null
    }
    throw error
  } finally {
    await probe.end()
  }
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

function service(db: MemoryDb, options: { startupSweepsDisabled?: boolean } = {}) {
  return new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    semantic: semanticDisabled, backgroundTimersDisabled: true,
    dataDir: mkdtempSync(join(tmpdir(), 'codorq-request-init-')), ...options
  })
}

test('postgres: a request init while a GET holds agent_instances does not deadlock', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  const pool = db.getAdapter().requirePostgres()
  const reader = await pool.connect()
  try {
    // The shape of the agents route: read agent_instances, then tasks, in one statement's snapshot.
    await reader.query('BEGIN')
    await reader.query('SELECT count(*) FROM agent_instances')
    const requestInit = service(db, { startupSweepsDisabled: true }).init()
    // Give a lock-taking init time to take tasks and queue behind the reader, as it did before.
    await new Promise((resolve) => setTimeout(resolve, 300))
    await reader.query('SELECT count(*) FROM tasks')
    await reader.query('COMMIT')
    await requestInit
  } catch (error) {
    await reader.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    reader.release()
    await db.close()
  }
})

test('postgres: a request-scoped service init issues no DDL and no writes', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    // createTestMemoryDb has already initialized the database, as the web server does at startup.
    const pool = db.getAdapter().requirePostgres()
    // Every statement reaches a client, whether through pool.query or a checked-out client.
    const statements: string[] = []
    const record = (client: pg.PoolClient) => {
      if ((client as any).__recorded) return
      ;(client as any).__recorded = true
      const clientQuery = client.query.bind(client) as (...args: unknown[]) => unknown
      ;(client as any).query = (...args: unknown[]) => {
        const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text
        if (typeof text === 'string') statements.push(text)
        return clientQuery(...args)
      }
    }
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown
    ;(pool as any).connect = (callback?: (error: Error | undefined, client: pg.PoolClient, done: () => void) => void) => {
      if (typeof callback === 'function') {
        return connect((error: Error | undefined, client: pg.PoolClient, done: () => void) => {
          if (client) record(client)
          callback(error, client, done)
        })
      }
      return (connect() as Promise<pg.PoolClient>).then((client) => { record(client); return client })
    }
    try {
      await service(db, { startupSweepsDisabled: true }).init()
    } finally {
      ;(pool as any).connect = connect
    }
    const writes = statements.filter((sql) => /\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/i.test(sql))
    assert.deepEqual(writes.map((sql) => sql.trim().split('\n')[0].slice(0, 80)), [])
  } finally {
    await db.close()
  }
})

test('postgres: the startup sweeps still run on a service that asks for them', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    const sweeps = ['expireAllStaleAgents', 'collapseDuplicateLiveTerminalBindingsAsync', 'refreshReviewQaFileMirrorsAsync']
    const long = service(db) as any
    const ran: string[] = []
    for (const name of sweeps) long[name] = async () => { ran.push(name); return 0 }
    await long.init()
    assert.deepEqual(ran, sweeps)

    const perRequest = service(db, { startupSweepsDisabled: true }) as any
    for (const name of sweeps) perRequest[name] = async () => { throw new Error(`a request-scoped service ran ${name}`) }
    await perRequest.init()
  } finally {
    await db.close()
  }
})
