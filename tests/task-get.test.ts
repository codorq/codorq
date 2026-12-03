import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const eventsDir = testFixturePath('events-task-get')
  const logger = createMemoryEventLogger(eventsDir)
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixturePath('task-get'),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('getTaskDetail returns task with dependencies', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertTaskList({ id: 'work::list1', title: 'List 1' })
    
    service.upsertWorkspace({ id: 'ws-get-detail', title: 'Test', paths: ['/tmp'] })

    // Create task as ready, then move to done
    const task1 = service.createTask({
      listId: 'work::list1',
      title: 'Task 1',
      status: 'ready',
      metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    
    const lead = await service.registerAgentInstance({
      workspaceId: 'ws-get-detail',
      family: 'antigravity',
      roles: ['lead', 'dev', 'reviewer', 'qa'],
      claimLeadIfMissing: true,
    })
    service.updateTask({ id: task1.id, status: 'in_progress', actorAgentId: lead.id })
    service.updateTask({ id: task1.id, status: 'ready_for_review', actorAgentId: lead.id })
    service.updateTask({ id: task1.id, status: 'review_in_progress', actorAgentId: lead.id })
    service.updateTask({ id: task1.id, status: 'ready_for_qa', actorAgentId: lead.id })
    service.updateTask({ id: task1.id, status: 'qa_in_progress', actorAgentId: lead.id })
    service.updateTask({ id: task1.id, status: 'done', actorAgentId: lead.id })

    const task2 = service.createTask({
      listId: 'work::list1',
      title: 'Task 2',
      status: 'ready',
      metadata: {
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['test']
      }
    })
    
    service.addTaskDependency({
      taskId: task2.id,
      dependsOnTaskId: task1.id
    })
    
    const detail = service.getTaskDetail(task2.id)
    assert.ok(detail)
    assert.equal(detail.id, task2.id)
    assert.equal(detail.title, 'Task 2')
    assert.deepEqual(detail.dependsOn, [task1.id])
    assert.deepEqual(detail.blockedBy, []) // task1 is done
    assert.equal(detail.isReady, true)
    
    // Add a blocking dependency
    const task3 = service.createTask({
      listId: 'work::list1',
      title: 'Task 3',
      status: 'ready',
      metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    service.updateTask({ id: task3.id, status: 'in_progress', actorAgentId: lead.id })
    service.addTaskDependency({
      taskId: task2.id,
      dependsOnTaskId: task3.id
    })
    
    const detail2 = service.getTaskDetail(task2.id)
    assert.ok(detail2)
    assert.deepEqual(detail2.dependsOn.sort(), [task1.id, task3.id].sort())
    assert.deepEqual(detail2.blockedBy, [task3.id])
    assert.equal(detail2.isReady, false)
  } finally {
    await db.close()
  }
})

test('getTaskDetail returns null for missing task or namespace mismatch', async () => {
  const { db, service } = await createTestService()
  try {
    assert.equal(service.getTaskDetail('missing'), null)
    
    service.upsertTaskList({ id: 'work::list1', title: 'List 1' })
    
    // Manually insert a task with a different namespace
    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO tasks (id, list_id, title, status, priority, created_at, updated_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('other-task', 'work::list1', 'Other Task', 'draft', 2, now, now, JSON.stringify({ namespace: 'other' }))
    
    // Should be null because namespace mismatch
    assert.equal(service.getTaskDetail('other-task'), null)
  } finally {
    await db.close()
  }
})
