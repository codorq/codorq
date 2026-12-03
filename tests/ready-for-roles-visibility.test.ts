
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('reviewer should see ready_for_review tasks regardless of requiredRoles', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: { enabled: false } as any
    })

    const wsId = 'ws-visibility-review'
    await service.upsertWorkspace({ id: wsId, title: 'WS Visibility Review', paths: ['/tmp'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })

    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['reviewer']
    })

    // 1. Create a task in ready status
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review task',
      status: 'ready',
      actorAgent: 'codex',
      actorAgentId: dev.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev', 'reviewer', 'qa'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    // 2. Move through in_progress to ready_for_review
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ 
      id: task.id, 
      status: 'ready_for_review', 
      actorAgentId: dev.id,
      metadata: { ...task.metadata, assignedAgentId: null } // Unassign to make it actionable for others
    })

    // 3. Check visibility via workspaceBootstrap (lite)
    const reviewerBootstrap = await service.workspaceBootstrap(wsId, reviewer.id, { lite: true })
    const reviewerReadyTasks = reviewerBootstrap?.tasks?.readyForMyRoles?.reviewer || []

    assert.ok(reviewerReadyTasks.some(t => t.id === task.id), 'Reviewer should see ready_for_review task even if requiredRoles is dev')

  } finally {
    await memoryDb.close()
  }
})

test('qa agent should see ready_for_qa tasks regardless of requiredRoles', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: { enabled: false } as any
    })

    const wsId = 'ws-visibility-qa'
    await service.upsertWorkspace({ id: wsId, title: 'WS Visibility QA', paths: ['/tmp'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })

    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer']
    })

    const qaAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['qa']
    })

    // 1. Create a task and move to ready_for_review
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'QA task',
      status: 'ready',
      actorAgent: 'codex',
      actorAgentId: dev.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev', 'reviewer', 'qa'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id, metadata: { ...task.metadata, assignedAgentId: null } })
    
    // 2. Move through review_in_progress to ready_for_qa
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ 
      id: task.id, 
      status: 'ready_for_qa', 
      actorAgentId: reviewer.id,
      metadata: { ...task.metadata, assignedAgentId: null } 
    })

    // 3. Check visibility via workspaceBootstrap (lite)
    const bootstrap = await service.workspaceBootstrap(wsId, qaAgent.id, { lite: true })
    const qaReadyTasks = bootstrap?.tasks?.readyForMyRoles?.qa || []

    assert.ok(qaReadyTasks.some(t => t.id === task.id), 'QA agent should see ready_for_qa task')

  } finally {
    await memoryDb.close()
  }
})

test('multi-role reviewer is excluded from QA role-pull after reviewing the task', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: { enabled: false } as any
    })

    const wsId = 'ws-visibility-sod-reviewer-qa'
    await service.upsertWorkspace({ id: wsId, title: 'WS Visibility SoD', paths: ['/tmp'] })

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const reviewerQa = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['reviewer', 'qa'] })
    const distinctQa = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewerQa.id, sessionId: 'sess-reviewer-qa' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: distinctQa.id, sessionId: 'sess-distinct-qa' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'QA SoD task',
      status: 'ready',
      actorAgent: 'codex',
      actorAgentId: dev.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewerQa.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewerQa.id })

    const reviewerWork = await service.workspaceMyWork(wsId, reviewerQa.id, 5, { includeRecentResults: false })
    const reviewerQaTasks = reviewerWork.ok ? reviewerWork.readyForMyRoles.qa || [] : []
    assert.equal(reviewerQaTasks.some(t => t.id === task.id), false, 'reviewer/qa agent must not see the QA gate it just reviewed')

    const distinctWork = await service.workspaceMyWork(wsId, distinctQa.id, 5, { includeRecentResults: false })
    const distinctQaTasks = distinctWork.ok ? distinctWork.readyForMyRoles.qa || [] : []
    assert.equal(distinctQaTasks.some(t => t.id === task.id), true, 'distinct QA agent should still see the QA gate')
  } finally {
    await memoryDb.close()
  }
})
