import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { canTransitionTaskStatus, usesFixOwnerFallbackLane } from '../src/tasks/status.js'
import { createTestMemoryDb } from './support/memory-db.js'

function createService(memoryDb: Awaited<ReturnType<typeof createTestMemoryDb>>): MemoryService {
  return new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
}

async function seedChangesRequiredTask(
  service: MemoryService,
  wsId: string,
  requiredRoles: string[]
): Promise<{ taskId: string; devId: string; reviewerId: string }> {
  service.upsertWorkspace({ id: wsId, title: `WS ${wsId}`, paths: ['/tmp'] })

  const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['reviewer'] })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: `${wsId}-sess-dev` })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewer.id, sessionId: `${wsId}-sess-reviewer` })

  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Reopened task owed back to the implementer',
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
  service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
  service.updateTask({
    id: task.id,
    status: 'changes_required',
    actorAgentId: reviewer.id,
    metadata: { assignedAgentId: null, requiredRoles }
  })

  return { taskId: task.id, devId: dev.id, reviewerId: reviewer.id }
}

test('changes_required task with implementation requiredRoles is visible in the dev pull queue', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = createService(memoryDb)
    const wsId = 'ws-changes-required-dev-lane'
    const { taskId, devId } = await seedChangesRequiredTask(service, wsId, ['dev'])

    const work = await service.workspaceMyWork(wsId, devId, 10, { includeRecentResults: false })
    assert.equal(work.ok, true)
    const devQueue = work.ok ? work.readyForMyRoles.dev || [] : []
    const entry = devQueue.find((t) => t.id === taskId)
    assert.ok(entry, 'dev agent must see the reopened changes_required task in readyForMyRoles.dev')
    assert.equal(entry!.status, 'changes_required', 'queue entry must stay distinguishable from generic ready work')
  } finally {
    await memoryDb.close()
  }
})

test('changes_required task whose requiredRoles name no implementation role falls back to the dev lane', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = createService(memoryDb)
    const wsId = 'ws-changes-required-fix-owner-fallback'
    const { taskId, devId } = await seedChangesRequiredTask(service, wsId, ['reviewer', 'qa'])

    assert.equal(usesFixOwnerFallbackLane('changes_required', ['reviewer', 'qa']), true)
    assert.equal(usesFixOwnerFallbackLane('changes_required', ['docs_dev']), false)
    assert.equal(usesFixOwnerFallbackLane('ready', ['reviewer']), false)

    const work = await service.workspaceMyWork(wsId, devId, 10, { includeRecentResults: false })
    assert.equal(work.ok, true)
    const devQueue = work.ok ? work.readyForMyRoles.dev || [] : []
    assert.ok(
      devQueue.some((t) => t.id === taskId),
      'a reopened task carrying only review-stage requiredRoles must still surface to the dev lane'
    )
  } finally {
    await memoryDb.close()
  }
})

test('changes_required task appears in workspace_idle_report actionableTasks as its own bucket', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = createService(memoryDb)
    const wsId = 'ws-changes-required-idle-report'
    const { taskId } = await seedChangesRequiredTask(service, wsId, ['dev'])

    const report = await service.workspaceIdleReport(wsId)
    assert.ok(report.ok, 'idle report must succeed')
    const bucket = report.actionableTasks.changes_required
    assert.ok(bucket.some((t) => t.id === taskId), 'changes_required work must be dispatchable from the idle report')
    assert.equal(
      report.actionableTasks.ready.some((t) => t.id === taskId),
      false,
      'reopened work must not be merged into the ready bucket'
    )
  } finally {
    await memoryDb.close()
  }
})

test('changes_required keeps its transition gates: no direct route to review, done stays terminal', async () => {
  assert.equal(canTransitionTaskStatus('changes_required', 'ready_for_review'), false)
  assert.equal(canTransitionTaskStatus('changes_required', 'in_progress'), true)
  assert.equal(canTransitionTaskStatus('done', 'in_progress'), false)

  const memoryDb = await createTestMemoryDb()
  try {
    const service = createService(memoryDb)
    const wsId = 'ws-changes-required-transitions'
    const { taskId, devId } = await seedChangesRequiredTask(service, wsId, ['dev'])

    assert.throws(
      () => service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId }),
      /Invalid task status transition: changes_required -> ready_for_review/
    )

    const reopened = service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    assert.equal(reopened.status, 'in_progress', 'the fix owner reopens the task with changes_required -> in_progress')
  } finally {
    await memoryDb.close()
  }
})
