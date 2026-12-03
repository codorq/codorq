import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot()
  } as any)
  return { db, service }
}

function forceTaskStatus(
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  taskId: string,
  status: string,
  metadata: Record<string, unknown>
) {
  db.raw().prepare(
    `UPDATE tasks SET status = ?, metadata_json = ?, updated_at = ? WHERE id = ?`
  ).run(status, JSON.stringify(metadata), new Date().toISOString(), taskId)
}

function forceAgentStatus(
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  agentId: string,
  status: string
) {
  db.raw().prepare(
    `UPDATE agent_instances SET status = ?, updated_at = ? WHERE id = ?`
  ).run(status, new Date().toISOString(), agentId)
}

test('sweepStaleBlockedTasksSqlite resets blocked task with resolved deps and expired agent', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-blocked-1'
    service.upsertWorkspace({ id: wsId, title: 'WS', paths: ['/tmp/ws-stale-blocked-1'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const listId = `work::workspace-${wsId}`

    const task = service.createTask({
      listId,
      title: 'Task stuck in blocked',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ac1'], testPlan: ['tp1'] }
    })

    // Force to blocked with the agent as assigned owner
    forceTaskStatus(db, task.id, 'blocked', {
      workspaceId: wsId,
      namespace: 'work',
      assignedAgentId: agent.id
    })
    // Expire the agent directly in DB
    forceAgentStatus(db, agent.id, 'expired')

    const recovered = (service as any).sweepStaleBlockedTasksSqlite() as number
    assert.equal(recovered, 1)

    const updated = db.raw().prepare(`SELECT status, metadata_json FROM tasks WHERE id = ?`).get(task.id) as {
      status: string
      metadata_json: string
    }
    assert.equal(updated.status, 'ready')
    const meta = JSON.parse(updated.metadata_json)
    assert.equal(meta.assignedAgentId, undefined)
    assert.equal(meta.routing?.previousAssignedAgentId, agent.id)
    assert.ok(meta.staleBlockedRecoveredAt)
  } finally {
    await db.close()
  }
})

test('sweepStaleBlockedTasksSqlite does not reset blocked task that still has active blockers', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-blocked-2'
    service.upsertWorkspace({ id: wsId, title: 'WS', paths: ['/tmp/ws-stale-blocked-2'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const listId = `work::workspace-${wsId}`

    const blocker = service.createTask({ listId, title: 'Blocker', status: 'ready', metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ac1'], testPlan: ['tp1'] } })
    const task = service.createTask({ listId, title: 'Blocked task', status: 'ready', metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ac1'], testPlan: ['tp1'] } })
    service.addTaskDependency({ taskId: task.id, dependsOnTaskId: blocker.id, actorAgent: 'claude' })

    forceTaskStatus(db, task.id, 'blocked', { workspaceId: wsId, namespace: 'work', assignedAgentId: agent.id })
    forceAgentStatus(db, agent.id, 'expired')

    // blocker is still 'ready' (not done) → task should NOT be recovered
    const recovered = (service as any).sweepStaleBlockedTasksSqlite() as number
    assert.equal(recovered, 0)

    const row = db.raw().prepare(`SELECT status FROM tasks WHERE id = ?`).get(task.id) as { status: string }
    assert.equal(row.status, 'blocked')
  } finally {
    await db.close()
  }
})

test('sweepStaleBlockedTasksSqlite does not reset blocked task if assigned agent is still active', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-blocked-3'
    service.upsertWorkspace({ id: wsId, title: 'WS', paths: ['/tmp/ws-stale-blocked-3'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const listId = `work::workspace-${wsId}`
    const task = service.createTask({ listId, title: 'Blocked but agent active', status: 'ready', metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ac1'], testPlan: ['tp1'] } })

    forceTaskStatus(db, task.id, 'blocked', { workspaceId: wsId, namespace: 'work', assignedAgentId: agent.id })
    // agent stays active

    const recovered = (service as any).sweepStaleBlockedTasksSqlite() as number
    assert.equal(recovered, 0)

    const row = db.raw().prepare(`SELECT status FROM tasks WHERE id = ?`).get(task.id) as { status: string }
    assert.equal(row.status, 'blocked')
  } finally {
    await db.close()
  }
})

test('sweepStaleBlockedTasksSqlite does not reset blocked task with no assignedAgentId', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-blocked-4'
    service.upsertWorkspace({ id: wsId, title: 'WS', paths: ['/tmp/ws-stale-blocked-4'] })
    const listId = `work::workspace-${wsId}`
    const task = service.createTask({ listId, title: 'Orphaned blocked', status: 'ready', metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ac1'], testPlan: ['tp1'] } })

    forceTaskStatus(db, task.id, 'blocked', { workspaceId: wsId, namespace: 'work' })

    const recovered = (service as any).sweepStaleBlockedTasksSqlite() as number
    assert.equal(recovered, 0)
  } finally {
    await db.close()
  }
})

test('sweepStaleBlockedTasksSqlite resets when blocker dep is done', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-blocked-5'
    service.upsertWorkspace({ id: wsId, title: 'WS', paths: ['/tmp/ws-stale-blocked-5'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const listId = `work::workspace-${wsId}`

    const blocker = service.createTask({ listId, title: 'Resolved blocker', status: 'ready', metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ac1'], testPlan: ['tp1'] } })
    const task = service.createTask({ listId, title: 'Blocked but deps resolved', status: 'ready', metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ac1'], testPlan: ['tp1'] } })
    service.addTaskDependency({ taskId: task.id, dependsOnTaskId: blocker.id, actorAgent: 'claude' })

    // Mark blocker as done
    forceTaskStatus(db, blocker.id, 'done', { workspaceId: wsId, namespace: 'work' })
    forceTaskStatus(db, task.id, 'blocked', { workspaceId: wsId, namespace: 'work', assignedAgentId: agent.id })
    forceAgentStatus(db, agent.id, 'expired')

    const recovered = (service as any).sweepStaleBlockedTasksSqlite() as number
    assert.equal(recovered, 1)

    const row = db.raw().prepare(`SELECT status FROM tasks WHERE id = ?`).get(task.id) as { status: string }
    assert.equal(row.status, 'ready')
  } finally {
    await db.close()
  }
})

test('expireAllStaleAgents triggers stale-blocked recovery sweep', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-blocked-6'
    service.upsertWorkspace({ id: wsId, title: 'WS', paths: ['/tmp/ws-stale-blocked-6'] })

    // Register agent with a session so it can go stale
    service.upsertSession({ id: 'sess-stale-6', agent: 'claude' })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-stale-6'
    })
    const listId = `work::workspace-${wsId}`
    const task = service.createTask({
      listId, title: 'Task blocked on expired agent', status: 'ready',
      metadata: { workspaceId: wsId, assignedAgentId: agent.id, acceptanceCriteria: ['ac1'], testPlan: ['tp1'] }
    })

    // Directly expire agent and set task to blocked
    forceAgentStatus(db, agent.id, 'expired')
    forceTaskStatus(db, task.id, 'blocked', { workspaceId: wsId, namespace: 'work', assignedAgentId: agent.id })

    await service.expireAllStaleAgents()

    const row = db.raw().prepare(`SELECT status FROM tasks WHERE id = ?`).get(task.id) as { status: string }
    assert.equal(row.status, 'ready')
  } finally {
    await db.close()
  }
})

test('sweepStaleBlockedTasksSqlite posts notification to lead channel (AC5)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-channel-post-1'
    service.upsertWorkspace({ id: wsId, title: 'WS', paths: ['/tmp/ws-channel-post-1'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const listId = `work::workspace-${wsId}`

    const task = service.createTask({
      listId,
      title: 'Task for channel post test',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ac1'], testPlan: ['tp1'] }
    })

    forceTaskStatus(db, task.id, 'blocked', {
      workspaceId: wsId,
      namespace: 'work',
      assignedAgentId: agent.id
    })
    forceAgentStatus(db, agent.id, 'expired')

    const posts: any[] = []
    // @ts-ignore - injecting mock
    service.postChannelMessage = async (input: any) => {
      posts.push(input)
    }

    const recovered = (service as any).sweepStaleBlockedTasksSqlite() as number
    assert.equal(recovered, 1)

    assert.equal(posts.length, 1)
    assert.equal(posts[0].workspaceId, wsId)
    assert.equal(posts[0].topic, `workspace/${wsId}/lead`)
    assert.ok(posts[0].message.includes('auto-reset to ready'))
    assert.ok(posts[0].message.includes('Task for channel post test'))
    assert.equal(posts[0].metadata.taskId, task.id)
    assert.equal(posts[0].metadata.previousAgentId, agent.id)
  } finally {
    await db.close()
  }
})

test('sweepStaleBlockedTasksSqlite heals legacy assignment recovery block to review stage', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stale-blocked-legacy-review'
    service.upsertWorkspace({ id: wsId, title: 'WS', paths: ['/tmp/ws-stale-blocked-legacy-review'] })
    const listId = `work::workspace-${wsId}`

    const task = service.createTask({
      listId,
      title: 'Legacy review block',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['reviewer'],
        routing: {
          requiredRoles: ['reviewer'],
          implementationAssignedAgentId: 'impl-1',
          implementationRequiredRoles: ['dev']
        },
        acceptanceCriteria: ['ac1'],
        testPlan: ['tp1']
      }
    })

    forceTaskStatus(db, task.id, 'blocked', {
      workspaceId: wsId,
      namespace: 'work',
      requiredRoles: ['reviewer'],
      routing: {
        requiredRoles: ['reviewer'],
        implementationAssignedAgentId: 'impl-1',
        implementationRequiredRoles: ['dev']
      },
      assignmentRecoveredFrom: 'expired-reviewer',
      blockedReason: 'assignment_recovery_no_replacement',
      acceptanceCriteria: ['ac1'],
      testPlan: ['tp1']
    })

    const recovered = (service as any).sweepStaleBlockedTasksSqlite() as number
    assert.equal(recovered, 1)

    const updated = db.raw().prepare(`SELECT status, metadata_json FROM tasks WHERE id = ?`).get(task.id) as {
      status: string
      metadata_json: string
    }
    assert.equal(updated.status, 'ready_for_review')
    const meta = JSON.parse(updated.metadata_json)
    assert.equal(meta.blockedReason, undefined)
    assert.equal(meta.assignedAgentId, undefined)
    assert.deepEqual(meta.requiredRoles, ['reviewer'])
    assert.deepEqual(meta.routing.requiredRoles, ['reviewer'])
    assert.equal(meta.routing.implementationAssignedAgentId, 'impl-1')
  } finally {
    await db.close()
  }
})
