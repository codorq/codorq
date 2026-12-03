import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const logger = createMemoryEventLogger(testFixturePath('events-task-update-short'))
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixturePath('task-update-short'),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('task_update accepts a short id prefix and resolves it to the full uuid', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertTaskList({ id: 'work::list1', title: 'List 1' })

    const created = service.createTask({
      listId: 'work::list1',
      title: 'Original title',
      status: 'draft',
      metadata: { requiredRoles: ['dev'] }
    })
    const fullId = created.id
    const shortId = fullId.slice(0, 8)
    assert.notEqual(shortId, fullId)

    const updated = service.updateTask({
      id: shortId,
      title: 'Updated title'
    })

    assert.equal(updated.id, fullId)
    assert.equal(updated.title, 'Updated title')

    const reloaded = service.getTaskDetail(fullId)
    assert.ok(reloaded)
    assert.equal(reloaded.title, 'Updated title')
  } finally {
    await db.close()
  }
})
