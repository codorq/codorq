import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function createService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  return { db, service }
}

test('recency boost breaks ties for identical scores', async () => {
  const { db, service } = await createService()
  
  const now = Date.now()
  const older = new Date(now - 1000 * 60 * 60).toISOString() // 1 hour ago
  const newer = new Date(now).toISOString() // now

  await service.syncMarkdownDocs([
    {
      path: 'older.md',
      scope: 'global',
      content: 'identical alpha older',
      updatedAt: older
    },
    {
      path: 'newer.md',
      scope: 'global',
      content: 'identical beta newer',
      updatedAt: newer
    }
  ])

  const results = await service.searchMemory('identical')
  assert.equal(results.length, 2)
  assert.equal(results[0].path, 'newer.md', 'Newer doc should be ranked first due to recency boost')
  assert.ok(results[0].score > results[1].score, 'Newer doc should have a higher score')
  
  await db.close()
})

test('supersedesId filters out old versions', async () => {
  const { db, service } = await createService()
  
  await service.syncMarkdownDocs([
    {
      path: 'v1.md',
      scope: 'global',
      content: 'old version',
      updatedAt: '2026-04-10T10:00:00Z'
    },
    {
      path: 'v2.md',
      scope: 'global',
      content: 'new version\n- supersedes=v1.md',
      updatedAt: '2026-04-11T10:00:00Z'
    }
  ])

  const results = await service.searchMemory('version')
  // v1.md should be filtered out because v2.md supersedes it
  const paths = results.map(r => r.path)
  assert.ok(paths.includes('v2.md'))
  assert.ok(!paths.includes('v1.md'), 'v1.md should be superseded and filtered out')
  
  await db.close()
})

test('topic latest-wins deduplication', async () => {
  const { db, service } = await createService()
  
  await service.syncMarkdownDocs([
    {
      path: 'topic-old.md',
      scope: 'lessons',
      content: '# Old Lesson\n- topic=testing\n- memoryType=lesson',
      updatedAt: '2026-04-10T10:00:00Z'
    },
    {
      path: 'topic-new.md',
      scope: 'lessons',
      content: '# New Lesson\n- topic=testing\n- memoryType=lesson',
      updatedAt: '2026-04-11T10:00:00Z'
    }
  ])

  const results = await service.searchMemory('testing')
  const paths = results.map(r => r.path)
  assert.equal(paths.length, 1, 'Should deduplicate by memoryType+topic')
  assert.equal(paths[0], 'topic-new.md', 'Newest topic entry should win')
  
  await db.close()
})
