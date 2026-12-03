import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  service.upsertWorkspace({ id: 'ws', title: 'WS', paths: ['/tmp/ws'] })
  const makeTask = (title: string) => service.createTask({ listId: 'work::workspace-ws', title })
  return { db, service, makeTask }
}

test('cycle detection: self-reference is rejected', async () => {
  const { db, service, makeTask } = await setup()
  try {
    const a = makeTask('A')
    await assert.rejects(
      () => service.addTaskDependencyAsync({ taskId: a.id, dependsOnTaskId: a.id }),
      /cannot depend on itself/
    )
  } finally {
    await db.close()
  }
})

test('cycle detection: indirect cycle A→B→C→A is rejected with cycle path', async () => {
  const { db, service, makeTask } = await setup()
  try {
    const a = makeTask('A')
    const b = makeTask('B')
    const c = makeTask('C')
    await service.addTaskDependencyAsync({ taskId: a.id, dependsOnTaskId: b.id })
    await service.addTaskDependencyAsync({ taskId: b.id, dependsOnTaskId: c.id })
    await assert.rejects(
      () => service.addTaskDependencyAsync({ taskId: c.id, dependsOnTaskId: a.id }),
      (err: Error) => {
        assert.match(err.message, /Adding dependency would create a cycle/)
        assert.ok(err.message.includes(a.id), 'error should name task A')
        assert.ok(err.message.includes(b.id), 'error should name task B')
        assert.ok(err.message.includes(c.id), 'error should name task C')
        return true
      }
    )
  } finally {
    await db.close()
  }
})

test('cycle detection: direct cycle A→B→A is rejected', async () => {
  const { db, service, makeTask } = await setup()
  try {
    const a = makeTask('A')
    const b = makeTask('B')
    await service.addTaskDependencyAsync({ taskId: a.id, dependsOnTaskId: b.id })
    await assert.rejects(
      () => service.addTaskDependencyAsync({ taskId: b.id, dependsOnTaskId: a.id }),
      (err: Error) => {
        assert.match(err.message, /Adding dependency would create a cycle/)
        assert.ok(err.message.includes(a.id))
        assert.ok(err.message.includes(b.id))
        return true
      }
    )
  } finally {
    await db.close()
  }
})

test('cycle detection: valid acyclic A→B, A→C are accepted', async () => {
  const { db, service, makeTask } = await setup()
  try {
    const a = makeTask('A')
    const b = makeTask('B')
    const c = makeTask('C')
    await service.addTaskDependencyAsync({ taskId: a.id, dependsOnTaskId: b.id })
    await service.addTaskDependencyAsync({ taskId: a.id, dependsOnTaskId: c.id })
    const detail = await service.getTaskDetailAsync(a.id)
    assert.equal(detail?.blockedBy.length, 2)
  } finally {
    await db.close()
  }
})
