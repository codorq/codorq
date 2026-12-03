import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import type { MemoryDb } from '../src/db/index.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// The dashboard's workspace GETs must only read. Bootstrap used to expire stale agents and recover
// their blocked tasks on every request, so concurrent bootstraps, summaries and agent listings
// wrote to the same agent_instances and tasks rows and Postgres answered 'deadlock detected'
// (task d8d2d4e4, finding 12a3c571). The fixtures below are exactly what that sweep acts on: an
// active agent whose session went stale, and a blocked task assigned to an agent that has expired.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
const WS = 'ws-read-only'
const LIST = `work::workspace-${WS}`
const ENV_KEYS = ['CODORQ_DIR', 'NODE_ENV', 'CODORQ_NAMESPACE', 'CODORQ_EVENTS_ENABLED', 'CODORQ_LOGGING_ENABLED', 'CODORQ_WATCH_ENABLED', 'CODORQ_SEMANTIC_ENABLED', 'CODORQ_SCHEDULER_DISABLED']
const WRITE = /\b(INSERT\s+INTO|UPDATE\s+[a-z_"]+\s+SET|DELETE\s+FROM|CREATE|ALTER|DROP|TRUNCATE)\b/i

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

// Records the text of every statement any pool client runs, however the caller reached it.
function recordStatements(pool: pg.Pool) {
  const statements: string[] = []
  let recording = false
  const wrap = (client: pg.PoolClient) => {
    if ((client as any).__recorded) return
    ;(client as any).__recorded = true
    const query = client.query.bind(client) as (...args: unknown[]) => unknown
    ;(client as any).query = (...args: unknown[]) => {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text
      if (recording && typeof text === 'string') statements.push(text)
      return query(...args)
    }
  }
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown
  ;(pool as any).connect = (callback?: (error: Error | undefined, client: pg.PoolClient, done: () => void) => void) => {
    if (typeof callback === 'function') {
      return connect((error: Error | undefined, client: pg.PoolClient, done: () => void) => {
        if (client) wrap(client)
        callback(error, client, done)
      })
    }
    return (connect() as Promise<pg.PoolClient>).then((client) => { wrap(client); return client })
  }
  return {
    start: () => { recording = true },
    stop: () => { recording = false; return statements.splice(0) },
    restore: () => { (pool as any).connect = connect }
  }
}

async function seedSweepTargets(db: MemoryDb) {
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    semantic: semanticDisabled, backgroundTimersDisabled: true, startupSweepsDisabled: true
  })
  await service.init()
  await service.upsertWorkspaceAsync({ id: WS, title: 'Read only', paths: ['/tmp/ws-read-only'] })
  await service.upsertTaskListAsync({ id: LIST, title: 'Read only' })
  const stale = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'sess-stale' })
  await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: stale.id, sessionId: 'sess-stale' })
  const gone = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-gone' })
  const blocked = await service.createTaskAsync({
    listId: LIST, title: 'Blocked on a departed agent', status: 'ready',
    metadata: { workspaceId: WS, assignedAgentId: gone.id, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
  })
  const pool = db.getAdapter().requirePostgres()
  const old = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
  await pool.query(`UPDATE sessions SET updated_at = $1 WHERE id = 'sess-stale'`, [old])
  await pool.query(`UPDATE agent_instances SET updated_at = $1 WHERE id = $2`, [old, stale.id])
  await pool.query(`UPDATE agent_instances SET status = 'expired' WHERE id = $1`, [gone.id])
  await pool.query(`UPDATE tasks SET status = 'blocked' WHERE id = $1`, [blocked.id])
  return { staleId: stale.id, blockedId: blocked.id }
}

async function withWebServer(db: MemoryDb, body: (base: string) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-web-read-only-'))
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  Object.assign(process.env, {
    CODORQ_DIR: dataDir, NODE_ENV: 'test', CODORQ_NAMESPACE: 'work', CODORQ_EVENTS_ENABLED: 'false',
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_WATCH_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false',
    CODORQ_SCHEDULER_DISABLED: 'true'
  })
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
  try {
    await body(`http://${runtime.host}:${runtime.port}`)
  } finally {
    await runtime.close()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
}

const ROUTES = [
  `/api/workspaces/bootstrap?namespace=work&workspaceId=${WS}`,
  '/api/workspaces/summaries?namespace=work',
  `/api/workspaces/agents?namespace=work&workspaceId=${WS}`
]

test('postgres: workspace GETs issue no writes even when stale agents and recoverable blocked tasks exist', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  const pool = db.getAdapter().requirePostgres()
  try {
    await withWebServer(db, async (base) => {
      // Seeded after the server started, so its own startup sweep has not already consumed them.
      const { staleId, blockedId } = await seedSweepTargets(db)
      const recorder = recordStatements(pool)
      try {
        recorder.start()
        for (const route of ROUTES) {
          const response = await fetch(base + route)
          assert.equal(response.status, 200, route)
          await response.arrayBuffer()
        }
        const writes = recorder.stop().filter((sql) => WRITE.test(sql))
        assert.deepEqual(writes.map((sql) => sql.replace(/\s+/g, ' ').trim().slice(0, 90)), [])
      } finally {
        recorder.restore()
      }
      const agent = await pool.query('SELECT status FROM agent_instances WHERE id = $1', [staleId])
      assert.equal(agent.rows[0].status, 'active', 'reading the dashboard did not expire the agent')
      const task = await pool.query('SELECT status FROM tasks WHERE id = $1', [blockedId])
      assert.equal(task.rows[0].status, 'blocked', 'reading the dashboard did not recover the task')
    })
  } finally {
    await db.close()
  }
})

test('postgres: concurrent bootstrap, summaries and agents GETs complete without deadlock', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    await withWebServer(db, async (base) => {
      await seedSweepTargets(db)
      for (let round = 0; round < 6; round += 1) {
        const responses = await Promise.all([...ROUTES, ...ROUTES].map(async (route) => {
          const response = await fetch(base + route)
          return { route, status: response.status, body: await response.text() }
        }))
        const failed = responses.filter((response) => response.status !== 200)
        assert.deepEqual(failed.map((response) => `${response.route} ${response.status} ${response.body.slice(0, 120)}`), [], `round ${round}`)
      }
    })
  } finally {
    await db.close()
  }
})
