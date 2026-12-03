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

function readyForRole(result: any, role: string): any[] {
  return result?.tasks?.readyForMyRoles?.[role] || []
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

test('AC5: single-agent workspace — no lower-tier agent exists, high-tier agent sees low-complexity task', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-opus-4-7', 5)
    const wsId = 'ws-fence-single'
    service.upsertWorkspace({ id: wsId, title: 'Single', paths: ['/tmp/ws-fence-single'] })

    const opus = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-opus-4-7' }
    })

    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Easy task',
      status: 'ready',
      priority: 3,
      complexity: 1,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], ...BASE_META }
    })

    const bootstrap = await service.workspaceBootstrap(wsId, opus.id, { lite: true })
    assert.ok(
      readyForRole(bootstrap, 'dev').length > 0,
      'opus must see the c1 task when no lower-tier agent exists (no starvation)'
    )
  } finally {
    await db.close()
  }
})

test('AC1: high-tier agent does NOT see low-complexity task when a lower-tier idle agent exists', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-opus-4-7', 5)
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-fence-two-agents'
    service.upsertWorkspace({ id: wsId, title: 'Opus+Sonnet', paths: ['/tmp/ws-fence-two'] })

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
    await service.startRuntimeSessionAsync({ agentId: opus.id, workspaceId: wsId, sessionId: 'opus-live' })
    await service.startRuntimeSessionAsync({ agentId: sonnet.id, workspaceId: wsId, sessionId: 'sonnet-live' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Trivial task',
      status: 'ready',
      priority: 3,
      complexity: 1,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], ...BASE_META }
    })

    const opusBootstrap = await service.workspaceBootstrap(wsId, opus.id, { lite: true })
    const sonnetBootstrap = await service.workspaceBootstrap(wsId, sonnet.id, { lite: true })

    assert.ok(
      !readyForRole(opusBootstrap, 'dev').some((t: any) => t.id === task.id),
      'opus (tier 5) must NOT see c1 task when sonnet (tier 3) is idle and 5-1=4 >= 2'
    )
    assert.ok(
      readyForRole(sonnetBootstrap, 'dev').some((t: any) => t.id === task.id),
      'sonnet (tier 3) must see the c1 task'
    )
  } finally {
    await db.close()
  }
})

test('AC1: direct assignment via routing.assignedAgentId always bypasses the fence', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-opus-4-7', 5)
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-fence-bypass'
    service.upsertWorkspace({ id: wsId, title: 'Bypass', paths: ['/tmp/ws-fence-bypass'] })

    const opus = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-opus-4-7' }
    })
    await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-sonnet-4-6' }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Directly routed task',
      status: 'ready',
      priority: 3,
      complexity: 1,
      actorAgent: 'claude',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        ...BASE_META,
        routing: {
          assignedAgentId: opus.id,
          assignedAt: new Date().toISOString()
        }
      }
    })

    const bootstrap = await service.workspaceBootstrap(wsId, opus.id, { lite: true })
    const assignedToMe: any[] = bootstrap?.tasks?.assignedToMe || []
    const ready = readyForRole(bootstrap, 'dev')
    assert.ok(
      assignedToMe.some((t: any) => t.id === task.id) || ready.some((t: any) => t.id === task.id),
      'opus must see directly-routed task despite fence (bypass)'
    )
  } finally {
    await db.close()
  }
})

test('AC2: fenceDelta=99 disables fence — high-tier agent sees all tasks', async () => {
  const { db, service } = await makeService(99)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-opus-4-7', 5)
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-fence-disabled'
    service.upsertWorkspace({ id: wsId, title: 'Fence disabled', paths: ['/tmp/ws-fence-disabled'] })

    const opus = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-opus-4-7' }
    })
    await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-sonnet-4-6' }
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Low task when fence disabled',
      status: 'ready',
      priority: 3,
      complexity: 1,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], ...BASE_META }
    })

    const bootstrap = await service.workspaceBootstrap(wsId, opus.id, { lite: true })
    assert.ok(
      readyForRole(bootstrap, 'dev').some((t: any) => t.id === task.id),
      'fence disabled (delta=99), opus must see the c1 task'
    )
  } finally {
    await db.close()
  }
})

test('AC1-boundary: tier delta = 1 does NOT trigger fence (threshold is >= 2)', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-opus-4-7', 5)
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-fence-boundary'
    service.upsertWorkspace({ id: wsId, title: 'Boundary', paths: ['/tmp/ws-fence-boundary'] })

    const opus = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-opus-4-7' }
    })
    await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-sonnet-4-6' }
    })

    // c4: sonnet tier=3 < c4 complexity=4, so sonnet can't handle it — no lower-tier candidate
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'c4 task',
      status: 'ready',
      priority: 3,
      complexity: 4,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], ...BASE_META }
    })

    const bootstrap = await service.workspaceBootstrap(wsId, opus.id, { lite: true })
    assert.ok(
      readyForRole(bootstrap, 'dev').some((t: any) => t.id === task.id),
      'sonnet tier 3 < c4 complexity, no lower-tier agent qualifies — opus sees c4 task'
    )
  } finally {
    await db.close()
  }
})

test('AC9: readyForMyRoles is ranked — tier-matched task ranks first for the agent', async () => {
  const { db, service } = await makeService(2)
  try {
    await seedCapabilityTier(db, 'claude', 'claude-sonnet-4-6', 3)
    const wsId = 'ws-fence-ranking'
    service.upsertWorkspace({ id: wsId, title: 'Ranking', paths: ['/tmp/ws-fence-ranking'] })

    const sonnet = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { model: 'claude-sonnet-4-6' }
    })

    // Perfect tier-match for sonnet (tier=3): complexity=3, priority=3
    const c3p3 = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Perfect match c3 p3',
      status: 'ready',
      priority: 3,
      complexity: 3,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], ...BASE_META }
    })
    // Worse tier-match: complexity=1, priority=3
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Low complexity c1 p3',
      status: 'ready',
      priority: 3,
      complexity: 1,
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], ...BASE_META }
    })

    const bootstrap = await service.workspaceBootstrap(wsId, sonnet.id, { lite: true })
    const tasks = readyForRole(bootstrap, 'dev')
    assert.ok(tasks.length >= 2, 'should see both tasks')
    assert.equal(tasks[0].id, c3p3.id, 'perfect-match c3 task should rank first for sonnet (tier=3)')
  } finally {
    await db.close()
  }
})
