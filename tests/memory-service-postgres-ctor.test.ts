import test from 'node:test'
import assert from 'node:assert/strict'
import type pg from 'pg'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { EngineMismatchError, type StorageAdapter } from '../src/db/adapter.js'
import { buildTestMemoryConfig } from './support/memory-db.js'

test('MemoryService constructor is safe for Postgres-engine MemoryDb', async () => {
  const db = new MemoryDb(buildTestMemoryConfig({ dbEngine: 'postgres' }))
  try {
    const service = new MemoryService(db)
    assert.equal(service.getAdapter().engine, 'postgres')
  } finally {
    await db.close()
  }
})

test('MemoryService.init routes expiry through async postgres path without sqlite prepare', async () => {
  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  const fakePool = {
    query: async (text: string, params: readonly unknown[] = []) => {
      queries.push({ text, params })
      if (/SELECT ai\.id, ai\.workspace_id AS "workspaceId"/.test(text)) {
        return { rows: [], rowCount: 0 }
      }
      if (/SELECT t\.id, t\.list_id AS "listId"/.test(text)) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const fakeDb = buildFakePostgresMemoryDb(fakePool)
  const service = new MemoryService(fakeDb)
  await service.init()

  assert.equal(service.getAdapter().engine, 'postgres')
  assert.ok(
    queries.some((q) => /FROM agent_instances ai/.test(q.text)),
    'expected SELECT against agent_instances during postgres startup expiry'
  )
})

test('MemoryService.expireAllStaleAgents maps aliased workspaceId from postgres row (regression: c0486bc8)', async () => {
  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  const fakePool = {
    query: async (text: string, params: readonly unknown[] = []) => {
      queries.push({ text, params })
      if (/SELECT ai\.id, ai\.workspace_id AS "workspaceId"/.test(text)) {
        return { rows: [{ id: 'agent-1', workspaceId: 'ws-1', sessionPid: null }], rowCount: 1 }
      }
      if (/SELECT id, workspace_id FROM agent_instances/.test(text)) {
        return { rows: [{ id: 'agent-1', workspace_id: 'ws-1' }], rowCount: 1 }
      }
      if (/UPDATE agent_instances\s+SET status = 'expired'/.test(text)) {
        return { rows: [], rowCount: 1 }
      }
      if (/SELECT id FROM agent_instances\s+WHERE is_lead = 1/.test(text)) {
        return { rows: [{ id: 'agent-1' }], rowCount: 1 }
      }
      if (/SELECT lead_state FROM workspaces/.test(text)) {
        return { rows: [{ lead_state: 'locked' }], rowCount: 1 }
      }
      if (/UPDATE workspaces\s+SET lead_agent_id = \$1/.test(text)) {
        return { rows: [], rowCount: 1 }
      }
      if (/SELECT t\.id, t\.list_id AS "listId"/.test(text)) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const fakeDb = buildFakePostgresMemoryDb(fakePool)
  const service = new MemoryService(fakeDb)
  const changes = await service.expireAllStaleAgents()
  assert.equal(changes, 1)

  const leadClear = queries.find((q) => /UPDATE workspaces\s+SET lead_agent_id = \$1/.test(q.text))
  assert.ok(leadClear, 'expected workspace lead-clear UPDATE to be issued')
  assert.equal(leadClear.params[1], 'stale_locked', 'lead-clear must set stale_locked state')
  assert.equal(leadClear.params[4], 'ws-1', 'lead-clear must use aliased workspaceId, not undefined')
  assert.equal(leadClear.params[5], 'agent-1')

  const transitionInsert = queries.find((q) => /INSERT INTO lead_transitions/.test(q.text))
  assert.ok(transitionInsert, 'expected lead_transitions INSERT after clearing stale lead')
  assert.equal(transitionInsert.params[1], 'ws-1', 'transition must record aliased workspaceId')
  assert.equal(transitionInsert.params[4], 'stale-expiry')
})

test('MemoryService.expireStaleAgents runs postgres flow and clears stale lead (regression: 9b885bcb)', async () => {
  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  const fakePool = {
    query: async (text: string, params: readonly unknown[] = []) => {
      queries.push({ text, params })
      if (/SELECT ai\.id, ai\.workspace_id AS "workspaceId"/.test(text) && /workspace_id = \$1/.test(text)) {
        return { rows: [{ id: 'agent-1', workspaceId: 'ws-1', sessionPid: null }], rowCount: 1 }
      }
      if (/UPDATE agent_instances\s+SET status = 'expired'/.test(text)) {
        return { rows: [], rowCount: 1 }
      }
      if (/SELECT id FROM agent_instances\s+WHERE is_lead = 1/.test(text)) {
        return { rows: [{ id: 'agent-1' }], rowCount: 1 }
      }
      if (/SELECT lead_state FROM workspaces/.test(text)) {
        return { rows: [{ lead_state: 'locked', leadState: 'locked' }], rowCount: 1 }
      }
      if (/UPDATE workspaces\s+SET lead_agent_id = \$1/.test(text)) {
        return { rows: [], rowCount: 1 }
      }
      if (/SELECT t\.id, t\.list_id AS "listId"/.test(text)) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const fakeDb = buildFakePostgresMemoryDb(fakePool)
  const service = new MemoryService(fakeDb)
  const changes = await service.expireStaleAgents('ws-1')
  assert.equal(changes, 1, 'expireStaleAgents should return real rowCount under postgres')

  const leadClear = queries.find((q) => /UPDATE workspaces\s+SET lead_agent_id = \$1/.test(q.text))
  assert.ok(leadClear, 'expected workspace lead-clear UPDATE to be issued under postgres path')

  const transitionInsert = queries.find((q) => /INSERT INTO lead_transitions/.test(q.text))
  assert.ok(transitionInsert, 'expected lead_transitions INSERT under postgres path')
  assert.equal(transitionInsert.params[1], 'ws-1')
  assert.equal(transitionInsert.params[2], 'agent-1')
  assert.equal(transitionInsert.params[4], 'stale-expiry')
})

test('MemoryService.init swallows Postgres connectivity failures without unhandled rejection (finding a527fd80)', async () => {
  const logged: Array<{ event: string; payload: Record<string, unknown> }> = []
  const fakePool = {
    query: async () => {
      throw new Error('getaddrinfo ENOTFOUND db.example.internal')
    }
  } as unknown as pg.Pool

  const fakeDb = buildFakePostgresMemoryDb(fakePool, {
    connection: { host: 'db.example.internal', port: 5432, database: 'codorq', user: 'codorq_app' }
  })
  const service = new MemoryService(fakeDb, {
    redactSensitive: true,
    namespace: 'work',
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private',
    runtimeLogger: {
      debug: () => {},
      info: () => {},
      warn: (_scope: string, event: string, payload?: Record<string, unknown>) => {
        logged.push({ event, payload: payload || {} })
      },
      error: () => {}
    }
  })

  let initError: unknown = null
  try {
    await service.init()
  } catch (err) {
    initError = err
  } finally {
    await service.close()
  }

  assert.equal(initError, null, 'init must not throw when Postgres is unreachable')
  const preflight = logged.find((entry) => entry.event === 'postgres-preflight-failed')
  assert.ok(preflight, 'expected postgres-preflight-failed warning')
  assert.equal(preflight.payload.engine, 'postgres', 'preflight payload must identify engine')
  assert.equal(preflight.payload.host, 'db.example.internal', 'preflight payload must include resolved host')
  assert.equal(preflight.payload.port, 5432, 'preflight payload must include resolved port')
  assert.equal(preflight.payload.database, 'codorq', 'preflight payload must include resolved database')
  assert.match(String(preflight.payload.error), /ENOTFOUND/, 'preflight payload must keep original error message')
  assert.ok(
    logged.some((entry) => entry.event === 'reaper-initial-sweep-failed'),
    'expected reaper-initial-sweep-failed warning when first sweep fails'
  )
})

test('MemoryService reaper tick logs and continues when adapter throws', async () => {
  const logged: Array<{ event: string; payload: Record<string, unknown> }> = []
  let callCount = 0
  const fakePool = {
    query: async () => {
      callCount += 1
      throw new Error('getaddrinfo ENOTFOUND localhost')
    }
  } as unknown as pg.Pool

  const fakeDb = buildFakePostgresMemoryDb(fakePool)
  const service = new MemoryService(fakeDb, {
    redactSensitive: true,
    namespace: 'work',
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private',
    runtimeLogger: {
      debug: () => {},
      info: () => {},
      warn: (_scope: string, event: string, payload?: Record<string, unknown>) => {
        logged.push({ event, payload: payload || {} })
      },
      error: () => {}
    }
  })

  await service.init()
  const callsAfterInit = callCount
  await assert.doesNotReject(service.expireAllStaleAgents().catch(() => {}))
  await service.close()

  assert.ok(callsAfterInit > 0, 'preflight or initial sweep should have hit the pool')
  assert.ok(
    logged.length > 0,
    'expected at least one warn log when postgres adapter throws during init'
  )
})

test('MemoryService.touchSession no-ops under postgres instead of crashing', () => {
  const fakePool = {
    query: async () => {
      throw new Error('touchSession should not reach pg.query under slice A guard')
    }
  } as unknown as pg.Pool
  const fakeDb = buildFakePostgresMemoryDb(fakePool)
  const service = new MemoryService(fakeDb)
  assert.equal(service.touchSession('sess-1'), false)
})

test('MemoryService.getWorkspaceSummariesAsync casts text metadata before JSON operators on postgres', async () => {
  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  const fakePool = {
    query: async (text: string, params: readonly unknown[] = []) => {
      queries.push({ text, params })
      if (/FROM workspaces/.test(text)) {
        return {
          rows: [{
            id: 'ws-1',
            title: 'Workspace 1',
            namespace: 'work',
            primaryPath: '/tmp/ws-1',
            status: 'active',
            leadAgentId: null,
            leadState: 'missing',
            createdAt: '2026-05-05T00:00:00.000Z',
            updatedAt: '2026-05-05T00:00:00.000Z',
            metadataJson: '{"namespace":"work"}'
          }],
          rowCount: 1
        }
      }
      if (/FROM workspace_paths/.test(text)) {
        return { rows: [{ path: '/tmp/ws-1' }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const fakeDb = buildFakePostgresMemoryDb(fakePool)
  const service = new MemoryService(fakeDb)
  const summaries = await service.getWorkspaceSummariesAsync()

  assert.equal(summaries.length, 1)
  const summaryQuery = queries.find((q) => /FROM tasks t/.test(q.text) && /summary_task_workflows/.test(q.text))
  assert.ok(summaryQuery, 'expected postgres summary-task query')
  assert.match(summaryQuery.text, /metadata_json::jsonb->>'isSummaryTask'/)
  assert.match(summaryQuery.text, /metadata_json::jsonb->>'summaryTask'/)
})

function buildFakePostgresMemoryDb(
  pool: pg.Pool,
  options?: { connection?: { host?: string | null; port?: number | null; database?: string | null; user?: string | null } }
): MemoryDb {
  const adapter = {
    engine: 'postgres' as const,
    init: async () => {},
    close: async () => {},
    requireSqlite: () => {
      throw new EngineMismatchError('sqlite', 'postgres')
    },
    requirePostgres: () => pool,
    describePostgresConnection: () => ({
      host: options?.connection?.host ?? null,
      port: options?.connection?.port ?? null,
      database: options?.connection?.database ?? null,
      user: options?.connection?.user ?? null
    })
  } as unknown as StorageAdapter
  return {
    getAdapter: () => adapter,
    getEngine: () => 'postgres',
    init: async () => {},
    close: async () => {},
    raw: () => {
      throw new EngineMismatchError('sqlite', 'postgres')
    },
    pg: () => pool
  } as unknown as MemoryDb
}
