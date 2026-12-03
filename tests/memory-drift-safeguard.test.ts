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
  const dataDir = join(tmpdir(), `codorq-test-drift-${randomUUID()}`)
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

test('drift safeguard: gen>2 candidate with only distill-derived refs is flagged driftRisk', async () => {
  const { service } = await setup()
  await service.upsertWorkspaceAsync({ id: 'ws-1', title: 'WS 1', paths: ['/'] })
  const run = await service.createDistillRunAsync({ workspaceId: 'ws-1' })
  const priorDistill = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Prior distill candidate',
    distillRunId: run.id,
    generation: 1
  })

  const newCandidate = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Gen3 from distill-only evidence',
    distillRunId: run.id,
    generation: 3,
    evidenceRefs: [priorDistill.id]
  })

  assert.equal((newCandidate.metadata as any)?.driftRisk, true)
})

test('drift safeguard: gen>2 candidate with at least one fresh non-distill ref is NOT flagged', async () => {
  const { service } = await setup()
  await service.upsertWorkspaceAsync({ id: 'ws-1', title: 'WS 1', paths: ['/'] })
  const run = await service.createDistillRunAsync({ workspaceId: 'ws-1' })
  const priorDistill = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Prior distill candidate',
    distillRunId: run.id,
    generation: 1
  })

  const candidate = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Gen3 with mixed evidence',
    distillRunId: run.id,
    generation: 3,
    evidenceRefs: [priorDistill.id, 'memory/external-source.md#L12']
  })

  assert.notEqual((candidate.metadata as any)?.driftRisk, true)
})

test('drift safeguard: gen<=2 candidate is never flagged regardless of evidence', async () => {
  const { service } = await setup()
  await service.upsertWorkspaceAsync({ id: 'ws-1', title: 'WS 1', paths: ['/'] })
  const candidate = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Gen2 with no evidence',
    generation: 2
  })
  assert.notEqual((candidate.metadata as any)?.driftRisk, true)
})

test('drift safeguard: gen>2 with empty evidence is still flagged', async () => {
  const { service } = await setup()
  await service.upsertWorkspaceAsync({ id: 'ws-1', title: 'WS 1', paths: ['/'] })
  const candidate = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Gen3 with no evidence',
    generation: 3
  })
  assert.equal((candidate.metadata as any)?.driftRisk, true)
})

test('classifyEvidenceRefsAsync surfaces distill-derived ref ids and freshness signal', async () => {
  const { service } = await setup()
  await service.upsertWorkspaceAsync({ id: 'ws-1', title: 'WS 1', paths: ['/'] })
  const run = await service.createDistillRunAsync({ workspaceId: 'ws-1' })
  const distillCand = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'distill-derived ref target',
    distillRunId: run.id,
    generation: 1
  })

  const onlyDistill = await service.classifyEvidenceRefsAsync([distillCand.id])
  assert.equal(onlyDistill.distillDerivedIds.has(distillCand.id), true)
  assert.equal(onlyDistill.hasFreshNonDistill, false)

  const mixed = await service.classifyEvidenceRefsAsync([distillCand.id, 'unknown-ref'])
  assert.equal(mixed.hasFreshNonDistill, true)

  const empty = await service.classifyEvidenceRefsAsync([])
  assert.equal(empty.hasFreshNonDistill, false)
  assert.equal(empty.distillDerivedIds.size, 0)
})

test('countDistillOnlyMemoryAsync scopes by distill-run workspaceId', async () => {
  const { service } = await setup()
  await service.upsertWorkspaceAsync({ id: 'ws-a', title: 'WS A', paths: ['/'] })
  await service.upsertWorkspaceAsync({ id: 'ws-b', title: 'WS B', paths: ['/'] })

  const runA = await service.createDistillRunAsync({ workspaceId: 'ws-a' })
  const runB = await service.createDistillRunAsync({ workspaceId: 'ws-b' })

  const adapter = (service as any).memDb.getAdapter()
  const db = adapter.requireSqlite()
  const now = new Date().toISOString()
  const insert = db.prepare(`
    INSERT INTO memory_docs (path, scope, content, updated_at, dream_run_id, generation, evidence_refs_json)
    VALUES (?, 'workspace', ?, ?, ?, 1, NULL)
  `)
  insert.run('memory/d1.md', 'c1', now, runA.id)
  insert.run('memory/d2.md', 'c2', now, runA.id)
  insert.run('memory/d3.md', 'c3', now, runB.id)

  const allCount = await service.countDistillOnlyMemoryAsync()
  assert.ok(allCount >= 3, `Global count should include all three docs, got ${allCount}`)

  const wsACount = await service.countDistillOnlyMemoryAsync('ws-a')
  assert.equal(wsACount, 2)

  const wsBCount = await service.countDistillOnlyMemoryAsync('ws-b')
  assert.equal(wsBCount, 1)
})
