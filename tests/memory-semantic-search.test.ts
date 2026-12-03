import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { combineHybridSemanticScore } from '../src/core/memory.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { MarkdownMemoryDoc } from '../src/memory/files.js'
import { partialRecord } from './support/partial-shape.js'

function semanticConfig(overrides: Partial<SemanticRuntimeConfig> = {}): SemanticRuntimeConfig {
  return {
    enabled: true,
    provider: 'external-cmd',
    model: 'test-embeddings',
    dims: 2,
    minScore: 0.5,
    maxCandidates: 20,
    scoreWeight: 2,
    vectorWeight: 0.7,
    ftsWeight: 0.3,
    embedCommand: 'printf "[1,0]"',
    commandTimeoutMs: 8000,
    httpTimeoutMs: 8000,
    ...overrides
  }
}

test('hybrid semantic score honors configurable vector and FTS weights', () => {
  const config = semanticConfig({ vectorWeight: 0.7, ftsWeight: 0.3 })

  assert.equal(combineHybridSemanticScore(1, 0, config), 0.7)
  assert.equal(combineHybridSemanticScore(0, 1, config), 0.3)
  assert.ok(Math.abs(
    combineHybridSemanticScore(0.2, 1, config, {
      semanticVectorWeight: 0.2,
      semanticFtsWeight: 0.8
    }) - 0.84
  ) < 0.000001)
})

test('semantic search returns paraphrase fixture that FTS-only misses', async () => {
  const db = await createTestMemoryDb()
  const disabledService = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { ...semanticConfig(), enabled: false }
  })
  await disabledService.syncMarkdownDocs([
    {
      path: 'memory/vehicle.md',
      scope: 'global',
      content: '# Vehicle\n\n- note: automobile service checklist\n',
      updatedAt: new Date().toISOString()
    },
    {
      path: 'memory/keywords.md',
      scope: 'global',
      content: '# Keywords\n\n- note: car repair appointment\n',
      updatedAt: new Date().toISOString()
    }
  ])

  const raw = db.raw()
  const docs = raw.prepare('SELECT id, path, updated_at as updatedAt FROM memory_docs').all() as Array<{
    id: number
    path: string
    updatedAt: string
  }>
  const insertVector = raw.prepare(`
    INSERT INTO memory_doc_vectors (doc_id, model, dims, vector_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  for (const doc of docs) {
    const vector = doc.path === 'memory/vehicle.md' ? [1, 0] : [0, 1]
    insertVector.run(doc.id, 'test-embeddings', 2, JSON.stringify(vector), doc.updatedAt)
  }

  const ftsOnly = await disabledService.searchMemory('car repair', { policy: 'default', limit: 10 })
  assert.ok(!ftsOnly.some((result) => result.path === 'memory/vehicle.md'))

  const semanticService = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticConfig()
  })
  const semantic = await semanticService.searchMemory('car repair', { policy: 'default', limit: 10 })
  assert.ok(semantic.some((result) => result.path === 'memory/vehicle.md'))
  await db.close()
})

test('semantic backfill is explicit and embeds indexed docs in batches', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticConfig({ embedCommand: 'printf "[3,4]"' })
  })
  const docs = [
    partialRecord<MarkdownMemoryDoc>({
      path: 'memory/global.md',
      scope: 'global',
      content: '# Global\n\n- note: vector me explicitly\n',
      updatedAt: new Date().toISOString()
    })
  ]
  await service.syncMarkdownDocs(docs)

  const raw = db.raw()
  const before = raw.prepare('SELECT COUNT(*) as count FROM memory_doc_vectors').get() as { count: number }
  assert.equal(before.count, 0)

  const progress: number[] = []
  const result = await service.backfillMemoryDocVectors({
    batchSize: 1,
    onProgress: (item) => progress.push(item.processed)
  })

  assert.deepEqual(progress, [1])
  assert.equal(result.processed, 1)
  assert.equal(result.embedded, 1)
  assert.equal(result.failed, 0)
  const row = raw.prepare('SELECT vector_json as vectorJson FROM memory_doc_vectors').get() as {
    vectorJson: string
  }
  assert.deepEqual(JSON.parse(row.vectorJson), [0.6, 0.8])

  await service.syncMarkdownDocs(docs)
  const afterResync = raw.prepare('SELECT COUNT(*) as count FROM memory_doc_vectors').get() as {
    count: number
  }
  assert.equal(afterResync.count, 1)
  await db.close()
})

test('semantic provider failure degrades search to FTS results', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticConfig({
      embedCommand: 'exit 2',
      commandTimeoutMs: 50
    })
  })
  await service.syncMarkdownDocs([
    {
      path: 'memory/fallback.md',
      scope: 'global',
      content: '# Fallback\n\n- note: lexical search survives semantic provider failure\n',
      updatedAt: new Date().toISOString()
    }
  ])

  const results = await service.searchMemory('lexical survives', { policy: 'default' })
  assert.ok(results.some((result) => result.path === 'memory/fallback.md'))
  await db.close()
})
