import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { partialMemoryConfig } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

async function setup() {
  const dataDir = join(tmpdir(), `codorq-test-distill-status-${randomUUID()}`)
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true })
  mkdirSync(join(dataDir, 'memory'), { recursive: true })
  const config = partialMemoryConfig({
    dataDir,
    memoryDir: join(dataDir, 'memory'),
    longTermMemoryPath: join(dataDir, 'memory', 'MEMORY.md'),
    events: { enabled: false, dir: join(dataDir, 'events') },
    namespace: 'test',
    policy: 'default' as const,
    sensitivity: 'public' as const,
    redactSensitive: true,
    db: { engine: 'sqlite' as const, sqlite: { path: join(dataDir, 'memory.db') } },
    semantic: { enabled: false, provider: 'local-hash' as const, maxCandidates: 100, minScore: 0.5, scoreWeight: 0.5 }
  })
  const db = new MemoryDb(config)
  const service = new MemoryService(db, partialServiceOptions({
    dataDir: config.dataDir,
    namespace: config.namespace,
    policy: config.policy,
    sensitivity: config.sensitivity,
    redactSensitive: config.redactSensitive,
    semantic: config.semantic
  }))
  await service.init()
  return { db, service }
}

test('listMemoryCandidatesAsync filters by distillRunId and returns staged candidate ids', async () => {
  const { service } = await setup()

  await service.upsertWorkspaceAsync({ id: 'ws-1', title: 'WS 1', paths: ['/'] })

  const runA = await service.createDistillRunAsync({ workspaceId: 'ws-1'})
  const runB = await service.createDistillRunAsync({ workspaceId: 'ws-1'})

  const candA1 = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Lesson A1',
    distillRunId: runA.id,
    generation: 1
  })
  const candA2 = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Lesson A2',
    distillRunId: runA.id,
    generation: 1
  })
  const candB1 = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Lesson B1',
    distillRunId: runB.id,
    generation: 1
  })

  const stagedForA = await service.listMemoryCandidatesAsync({ distillRunId: runA.id })
  assert.equal(stagedForA.length, 2)
  const idsForA = stagedForA.map((c) => c.id).sort()
  assert.deepEqual(idsForA, [candA1.id, candA2.id].sort())

  const stagedForB = await service.listMemoryCandidatesAsync({ distillRunId: runB.id })
  assert.equal(stagedForB.length, 1)
  assert.equal(stagedForB[0].id, candB1.id)

  const noRun = await service.listMemoryCandidatesAsync({ distillRunId: 'nonexistent-run-id' })
  assert.equal(noRun.length, 0)

  const legacyAlias = await service.listMemoryCandidatesAsync({ dreamRunId: runA.id })
  assert.deepEqual(legacyAlias.map((c) => c.id).sort(), [candA1.id, candA2.id].sort())
})

test('listMemoryCandidatesAsync combines distillRunId with workspaceId and status', async () => {
  const { service } = await setup()

  await service.upsertWorkspaceAsync({ id: 'ws-x', title: 'WS X', paths: ['/'] })

  const run = await service.createDistillRunAsync({ workspaceId: 'ws-x'})

  const cand = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-x',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Pending',
    distillRunId: run.id,
    generation: 1
  })
  const accepted = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-x',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Already accepted',
    distillRunId: run.id,
    generation: 1
  })
  await service.updateMemoryCandidateAsync(accepted.id, { status: 'accepted' })

  const pending = await service.listMemoryCandidatesAsync({
    workspaceId: 'ws-x',
    distillRunId: run.id,
    status: 'candidate'
  })
  assert.equal(pending.length, 1)
  assert.equal(pending[0].id, cand.id)
})

test('postgres distill run lookups preserve output candidate counts', async () => {
  const queries: Array<{ sql: string; params?: unknown[] }> = []
  const row = {
    id: 'run-pg',
    workspace_id: 'ws-pg',
    agent_id: null,
    agent_family: null,
    status: 'failed',
    started_at: '2026-06-25T10:00:00.000Z',
    ended_at: '2026-06-25T10:01:00.000Z',
    input_session_count: 0,
    input_candidate_count: 0,
    output_candidate_count: 3,
    metadata_json: '{"scope":"workspace"}'
  }
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params })
      if (sql.includes('FROM dream_runs WHERE id = $1')) return { rows: [row], rowCount: 1 }
      if (sql.includes('FROM dream_runs WHERE workspace_id = $1')) return { rows: [row], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }
  }
  const adapter = {
    engine: 'postgres' as const,
    requireSqlite: () => {
      throw new Error('sqlite should not be used')
    },
    requirePostgres: () => pool
  }
  const service = new MemoryService({
    getAdapter: () => adapter
  } as unknown as MemoryDb)

  const byId = await service.getDistillRunByIdAsync('run-pg')
  const latest = await service.getLatestDistillRunAsync('ws-pg')

  assert.equal(byId?.id, 'run-pg')
  assert.equal(byId?.status, 'failed')
  assert.equal(byId?.outputCandidateCount, 3)
  assert.equal(byId?.metadata?.scope, 'workspace')
  assert.equal(latest?.id, 'run-pg')
  assert.equal(latest?.outputCandidateCount, 3)
  assert.ok(queries.some((query) => query.sql.includes('WHERE id = $1') && query.params?.[0] === 'run-pg'))
  assert.ok(queries.some((query) => query.sql.includes('WHERE workspace_id = $1') && query.params?.[0] === 'ws-pg'))
})
