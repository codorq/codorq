import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function makeService(fenceDelta = 2) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    capabilityDownwardFenceDelta: fenceDelta
  })
  return { db, service }
}

async function seedCapabilityTier(db: any, family: string, model: string, tier: number) {
  db.getAdapter().requireSqlite().prepare(
    `INSERT OR REPLACE INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', 'test', datetime('now'), datetime('now'))`
  ).run(`${family}-${model}`, family, model, tier)
}

const BASE_META = {
  acceptanceCriteria: ['done'],
  testPlan: ['verify']
}

function makeInProgress(service: MemoryService, wsId: string, taskId: string, agentId: string) {
  service.updateTask({ id: taskId, status: 'in_progress', actorAgent: 'claude', actorAgentId: agentId })
}

test('AC3: in_progress task with over-allocated agent (delta >= 2) generates capability_over_allocation check', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-opus-4-7', 5)
    const wsId = 'ws-overalloc-1'
    service.upsertWorkspace({ id: wsId, title: 'Over-alloc', paths: ['/tmp/ws-overalloc-1'] })

    const opus = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-opus-4-7' }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Easy task',
      status: 'ready',
      priority: 3,
      complexity: 1,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: opus.id, ...BASE_META }
    })
    makeInProgress(service, wsId, task.id, opus.id)

    const { checks } = await service.memoryConsistencyChecks(wsId)
    const overAllocCheck = checks.find(
      (c: any) => c.kind === 'capability_over_allocation' && c.taskId === task.id
    )
    assert.ok(overAllocCheck, 'should find a capability_over_allocation check')
    assert.equal(overAllocCheck!.severity, 'low', 'severity must be low')
    assert.ok(overAllocCheck!.detail.includes('tier 5'), 'detail should mention tier')
    assert.ok(overAllocCheck!.detail.includes('complexity 1'), 'detail should mention complexity')
  } finally {
    await db.close()
  }
})

test('AC3: perfectly matched agent (tier delta < 2) does NOT generate over-allocation check', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-overalloc-match'
    service.upsertWorkspace({ id: wsId, title: 'Match', paths: ['/tmp/ws-overalloc-match'] })

    const sonnet = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-sonnet-4-6' }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'c2 task for sonnet',
      status: 'ready',
      priority: 3,
      complexity: 2,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: sonnet.id, ...BASE_META }
    })
    makeInProgress(service, wsId, task.id, sonnet.id)

    const { checks } = await service.memoryConsistencyChecks(wsId)
    const overAllocCheck = checks.find(
      (c: any) => c.kind === 'capability_over_allocation' && c.taskId === task.id
    )
    assert.ok(!overAllocCheck, 'tier delta = 3-2=1 < 2, no over-allocation check expected')
  } finally {
    await db.close()
  }
})

test('AC3: fenceDelta=1 (custom threshold) generates over-allocation check for delta=1', async () => {
  const { db, service } = await makeService(1)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-overalloc-delta1'
    service.upsertWorkspace({ id: wsId, title: 'Delta1', paths: ['/tmp/ws-overalloc-delta1'] })

    const sonnet = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-sonnet-4-6' }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'c2 task delta1',
      status: 'ready',
      priority: 3,
      complexity: 2,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: sonnet.id, ...BASE_META }
    })
    makeInProgress(service, wsId, task.id, sonnet.id)

    const { checks } = await service.memoryConsistencyChecks(wsId)
    const overAllocCheck = checks.find(
      (c: any) => c.kind === 'capability_over_allocation' && c.taskId === task.id
    )
    assert.ok(overAllocCheck, 'delta=1, tier 3 - c2 complexity 2 = 1 >= 1, check expected')
  } finally {
    await db.close()
  }
})

test('AC4: rebalanceRecommendations includes over-allocated task with suggested lower-tier idle agents', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-opus-4-7', 5)
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-rebalance-recs'
    service.upsertWorkspace({ id: wsId, title: 'Rebalance', paths: ['/tmp/ws-rebalance-recs'] })

    const opus = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-opus-4-7' }
    })
    const sonnet = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-sonnet-4-6' }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Over-alloc task with suggestion',
      status: 'ready',
      priority: 3,
      complexity: 1,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: opus.id, ...BASE_META }
    })
    makeInProgress(service, wsId, task.id, opus.id)

    const { rebalanceRecommendations } = await service.memoryConsistencyChecks(wsId)
    const rec = rebalanceRecommendations.find((r: any) => r.taskId === task.id)
    assert.ok(rec, 'rebalanceRecommendations should contain the over-allocated task')
    assert.equal(rec!.assignedAgentId, opus.id)
    assert.equal(rec!.assignedAgentTier, 5)
    assert.ok(
      rec!.suggestedAgents.some((a: any) => a.agentId === sonnet.id),
      'sonnet (tier 3 >= c1, < tier 5) should appear in suggestedAgents'
    )
  } finally {
    await db.close()
  }
})

test('AC4: rebalanceRecommendations is empty when nothing to rebalance', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-rebalance-empty'
    service.upsertWorkspace({ id: wsId, title: 'Empty', paths: ['/tmp/ws-rebalance-empty'] })

    const sonnet = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-sonnet-4-6' }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Good match c3',
      status: 'ready',
      priority: 3,
      complexity: 3,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: sonnet.id, ...BASE_META }
    })
    makeInProgress(service, wsId, task.id, sonnet.id)

    const { rebalanceRecommendations } = await service.memoryConsistencyChecks(wsId)
    assert.equal(rebalanceRecommendations.length, 0, 'no rebalance needed when tier matches complexity')
  } finally {
    await db.close()
  }
})

test('AC3+AC4: over-allocation is observable but does not block in_progress transition', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-opus-4-7', 5)
    const wsId = 'ws-nonblocking'
    service.upsertWorkspace({ id: wsId, title: 'Non-blocking', paths: ['/tmp/ws-nonblocking'] })

    const opus = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-opus-4-7' }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Non-blocking task',
      status: 'ready',
      priority: 3,
      complexity: 1,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: opus.id, ...BASE_META }
    })

    // Transition must succeed without error
    const updated = service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgent: 'claude',
      actorAgentId: opus.id
    })
    assert.equal(updated.status, 'in_progress', 'transition must succeed regardless of over-allocation')

    const { checks } = await service.memoryConsistencyChecks(wsId)
    assert.ok(
      checks.some((c: any) => c.kind === 'capability_over_allocation' && c.taskId === task.id),
      'over-allocation check exists after in_progress transition'
    )
  } finally {
    await db.close()
  }
})
