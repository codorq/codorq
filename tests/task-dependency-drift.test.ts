import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const eventsDir = testFixturePath('events-drift')
  const logger = createMemoryEventLogger(eventsDir)
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixturePath('drift'),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('task_dep_remove removes dependency edge and records event', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const t1 = service.createTask({ listId: 'work::workspace-ws1', title: 'T1' })
    const t2 = service.createTask({ listId: 'work::workspace-ws1', title: 'T2' })
    
    await service.addTaskDependencyAsync({ taskId: t1.id, dependsOnTaskId: t2.id })
    
    const taskBefore = await service.getTaskDetailAsync(t1.id)
    assert.equal(taskBefore?.blockedBy.length, 1)
    
    const ok = await service.removeTaskDependencyAsync({ taskId: t1.id, dependsOnTaskId: t2.id })
    assert.strictEqual(ok, true)
    
    const taskAfter = await service.getTaskDetailAsync(t1.id)
    assert.equal(taskAfter?.blockedBy.length, 0)
    
    // Verify event
    const events = await service.listTaskEventsAsync('work::workspace-ws1')
    assert.ok(events.some(e => e.taskId === t1.id && e.eventType === 'task_dependency_removed'))

  } finally {
    await db.close()
  }
})

test('consistency check flags dependency drift', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    // Summary A with Child A
    const sumA = service.createTask({ 
      listId: 'work::workspace-ws1', 
      title: 'Summary A', 
      metadata: { kind: 'delivery', phase: 'execution' } 
    })
    const childA = service.createTask({ 
      listId: 'work::workspace-ws1', 
      title: 'Child A',
      metadata: { 
        parentTaskId: sumA.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      } 
    })
    service.updateTask({ id: childA.id, status: 'ready' })
    service.updateTask({ id: childA.id, status: 'blocked' })
    
    // Summary B with Blocker B (Draft)
    const sumB = service.createTask({ listId: 'work::workspace-ws1', title: 'Summary B' })
    const blockerB = service.createTask({ 
      listId: 'work::workspace-ws1', 
      title: 'Blocker B', 
      status: 'draft',
      metadata: { parentTaskId: sumB.id } 
    })
    
    // Child A depends on Blocker B (Cross-summary and Draft)
    await service.addTaskDependencyAsync({ taskId: childA.id, dependsOnTaskId: blockerB.id })
    
    const checks = await service.memoryConsistencyChecks('ws1')
    
    // Should have at least two drift checks (cross-summary and stale-status)
    const driftChecks = checks.filter(c => c.kind === 'task_dependency_drift')
    assert.ok(driftChecks.length >= 2, `Expected at least 2 drift checks, found ${driftChecks.length}`)
    assert.ok(driftChecks.some(c => c.detail.includes('belongs to a different summary task')))
    assert.ok(driftChecks.some(c => c.detail.includes('is in state "draft"')))

  } finally {
    await db.close()
  }
})

test('workspace_my_work surfaces blocked tasks with titles', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({ workspaceId: 'ws1', family: 'antigravity', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: 'ws1', sessionId: 'sess1' })

    const t1 = service.createTask({ 
      listId: 'work::workspace-ws1', 
      title: 'Blocked Task', 
      metadata: { 
        assignedAgentId: agent.id, 
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      } 
    })
    service.updateTask({ id: t1.id, status: 'ready' })
    service.updateTask({ id: t1.id, status: 'blocked' })
    const t2 = service.createTask({ listId: 'work::workspace-ws1', title: 'Reason for Blocking' })
    await service.addTaskDependencyAsync({ taskId: t1.id, dependsOnTaskId: t2.id })
    
    const myWork = await service.workspaceMyWork('ws1', agent.id)
    if (!myWork.ok) throw new Error('myWork failed')
    
    assert.equal(myWork.myBlocked.length, 1)
    assert.equal(myWork.myBlocked[0].title, 'Blocked Task')
    assert.deepEqual(myWork.myBlocked[0].blockerTitles, ['Reason for Blocking'])

  } finally {
    await db.close()
  }
})
