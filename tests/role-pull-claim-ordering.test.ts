import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('role-pull claim auto-binds assignedAgentId and returns task in myInProgress', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-role-pull-claim'
    service.upsertWorkspace({ id: workspaceId, title: 'Role Pull Claim', paths: ['/tmp/ws-role-pull-claim'] })
    const dev = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-live'
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: dev.id,
      sessionId: 'dev-live'
    })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Claim me from role queue',
      status: 'ready',
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const before = await service.workspaceMyWork(workspaceId, dev.id)
    assert.equal(before.ok, true)
    assert.equal(before.readyForMyRoles.dev?.[0]?.id, task.id)
    assert.equal(before.readyForMyRoles.dev?.[0]?.claimMode, 'role_pull')

    service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgentId: dev.id,
      actorAgent: 'codex'
    })

    const after = await service.workspaceMyWork(workspaceId, dev.id)
    assert.equal(after.ok, true)
    assert.equal(after.myInProgress.length, 1)
    assert.equal(after.myInProgress[0].id, task.id)
    assert.equal(after.myInProgress[0].assignedAgentId, dev.id)
    assert.equal(after.myInProgress[0].claimMode, 'assigned')
  } finally {
    await db.close()
  }
})

test('workspace_my_work role queue uses deterministic pull ordering and diagnostics', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-role-pull-order'
    service.upsertWorkspace({ id: workspaceId, title: 'Role Pull Order', paths: ['/tmp/ws-role-pull-order'] })
    const dev = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-live'
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: dev.id,
      sessionId: 'dev-live'
    })

    const listId = `work::workspace-${workspaceId}`
    const blockedFollower = service.createTask({
      listId,
      title: 'Blocked follower',
      status: 'draft',
      priority: 4,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    const unblocking = service.createTask({
      listId,
      title: 'Unblocking ready task',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    const oldest = service.createTask({
      listId,
      title: 'Oldest same-priority task',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.addTaskDependency({ taskId: blockedFollower.id, dependsOnTaskId: unblocking.id, depType: 'blocks' })

    const work = await service.workspaceMyWork(workspaceId, dev.id)
    assert.equal(work.ok, true)
    const devQueue = work.readyForMyRoles.dev || []
    assert.equal(devQueue[0].id, unblocking.id)
    assert.equal(devQueue[0].queuePosition, 1)
    assert.ok(devQueue[0].queueReasons?.includes('unblocks 1 task'))
    assert.match(devQueue[0].visibilityReason || '', /requiredRoles include dev|dev pull lane/)
    assert.equal(devQueue[1].id, oldest.id)
  } finally {
    await db.close()
  }
})

test('leadView surfaces executable drafts and role-pull ready tasks', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-lead-queue-visibility'
    service.upsertWorkspace({ id: workspaceId, title: 'Lead Queue Visibility', paths: ['/tmp/ws-lead-queue-visibility'] })
    const lead = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true,
      sessionId: 'lead-live'
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: lead.id,
      sessionId: 'lead-live'
    })

    const listId = `work::workspace-${workspaceId}`
    const draft = service.createTask({
      listId,
      title: 'Executable draft',
      status: 'draft',
      priority: 0,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    const ready = service.createTask({
      listId,
      title: 'Role-pull ready',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const work = await service.workspaceMyWork(workspaceId, lead.id)
    assert.equal(work.ok, true)
    assert.equal(work.leadView?.executableDrafts?.[0]?.id, draft.id)
    assert.equal(work.leadView?.rolePullReady?.[0]?.id, ready.id)
  } finally {
    await db.close()
  }
})
