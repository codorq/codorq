import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { partialMemoryConfig } from './support/memory-db.js'

async function withService<T>(fn: (service: MemoryService) => Promise<T> | T): Promise<T> {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    return await fn(service)
  } finally {
    await db.close()
  }
}

test('createTask persists a tags array and echoes it in the created task', async () => {
  await withService((service) => {
    const created = service.createTask({
      listId: 'work::default',
      title: 'Tagged task',
      status: 'draft',
      tags: ['alpha', 'beta']
    })
    assert.deepEqual(created.tags, ['alpha', 'beta'], 'created task echoes persisted tags')

    const reread = service.getTaskDetail(created.id)
    assert.ok(reread, 'task is retrievable after creation')
    assert.deepEqual(reread!.tags, ['alpha', 'beta'], 'tags are durably persisted')
  })
})

test('createTask without tags yields an empty tags array', async () => {
  await withService((service) => {
    const created = service.createTask({
      listId: 'work::default',
      title: 'Untagged task',
      status: 'draft'
    })
    assert.deepEqual(created.tags, [], 'omitted tags default to empty array')

    const reread = service.getTaskDetail(created.id)
    assert.deepEqual(reread!.tags, [], 'no tags persisted when omitted')
  })
})
