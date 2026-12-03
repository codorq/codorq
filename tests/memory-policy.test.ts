import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { MarkdownMemoryDoc } from '../src/memory/files.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const semanticBrokenExternal: SemanticRuntimeConfig = {
  enabled: true,
  provider: 'external-cmd',
  model: 'broken-test-model',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  embedCommand: 'sleep 2',
  commandTimeoutMs: 50
}

async function createService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  return { db, service }
}

async function seedDocs(service: MemoryService, docs: MarkdownMemoryDoc[]): Promise<void> {
  await service.syncMarkdownDocs(docs)
}

test('strict policy excludes session search results', async () => {
  const { db, service } = await createService()
  service.upsertSession({ id: 's1', agent: 'codex', title: 'Alpha project' })
  service.addMessage({ sessionId: 's1', role: 'user', content: 'alpha signal' })

  seedDocs(service, [
    {
      path: 'memory/session/2026-02-01.md',
      scope: 'session',
      content: '# 2026-02-01\n\n- note: alpha signal\n',
      updatedAt: new Date().toISOString()
    }
  ])

  const results = await service.searchMemory('alpha', { policy: 'strict' })
  assert.ok(results.length > 0)
  assert.ok(results.every((result) => result.source === 'memory_doc'))
  await db.close()
})

test('sensitivity filter excludes confidential docs', async () => {
  const { db, service } = await createService()
  seedDocs(service, [
    {
      path: 'memory/insights.md',
      scope: 'insights',
      content: '# Insights\n\n- sensitivity=confidential\n- note: vault access\n',
      updatedAt: new Date().toISOString()
    },
    {
      path: 'memory/global.md',
      scope: 'global',
      content: '# Global\n\n- sensitivity=public\n- note: vault access\n',
      updatedAt: new Date().toISOString()
    }
  ])

  const results = await service.searchMemory('vault', { sensitivity: 'public' })
  assert.equal(results.length, 1)
  assert.equal(results[0]?.path, 'memory/global.md')
  await db.close()
})

test('memory-gc archives stale docs and hides them by default', async () => {
  const { db, service } = await createService()
  const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
  seedDocs(service, [
    {
      path: 'memory/session/2025-12-01.md',
      scope: 'session',
      content: '# 2025-12-01\n\n- note: old cache entry\n',
      updatedAt: oldDate
    }
  ])

  const preview = service.gcMemoryDocs({
    olderThanDays: 30,
    maxImportance: 1,
    maxAccessCount: 1,
    dryRun: true
  })
  assert.equal(preview.candidates.length, 1)

  const archived = service.gcMemoryDocs({
    olderThanDays: 30,
    maxImportance: 1,
    maxAccessCount: 1,
    dryRun: false
  })
  assert.equal(archived.archived, 1)

  const hidden = await service.searchMemory('cache')
  assert.equal(hidden.length, 0)

  const visible = await service.searchMemory('cache', { includeArchived: true })
  assert.equal(visible.length, 1)
  await db.close()
})

test('semantic embed failure does not break markdown indexing', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticBrokenExternal
  })

  await service.syncMarkdownDocs([
    {
      path: 'memory/global.md',
      scope: 'global',
      content: '# Global\n\n- note: fallback still searchable\n',
      updatedAt: new Date().toISOString()
    }
  ])

  const results = await service.searchMemory('fallback', { policy: 'strict' })
  assert.equal(results.length, 1)
  assert.equal(results[0]?.path, 'memory/global.md')
  await db.close()
})
