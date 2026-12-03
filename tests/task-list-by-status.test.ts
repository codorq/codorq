import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath, testFixtureRoot } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const logger = createMemoryEventLogger(testFixturePath('events'))
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('listTasksByStatusAsync returns tasks filtered by status', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const listId = 'work::workspace-ws1'

    service.createTask({ listId, title: 'Ready task 1', status: 'ready', actorAgent: 'claude', metadata: { workspaceId: 'ws1', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    service.createTask({ listId, title: 'Ready task 2', status: 'ready', actorAgent: 'claude', metadata: { workspaceId: 'ws1', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    service.createTask({ listId, title: 'Draft task', status: 'draft', actorAgent: 'claude', metadata: { workspaceId: 'ws1', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })

    const result = await service.listTasksByStatusAsync(listId, 'ready')
    assert.equal(result.items.length, 2)
    assert.ok(result.items.every((t) => t.status === 'ready'))
    assert.equal(result.truncated, false)

    const draftResult = await service.listTasksByStatusAsync(listId, 'draft')
    assert.equal(draftResult.items.length, 1)
    assert.equal(draftResult.items[0].title, 'Draft task')
  } finally {
    await db.close()
  }
})

test('listTasksByStatusAsync respects limit and sets truncated', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const listId = 'work::workspace-ws1'

    for (let i = 0; i < 5; i++) {
      service.createTask({ listId, title: `Ready task ${i}`, status: 'ready', actorAgent: 'claude', metadata: { workspaceId: 'ws1', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    }

    const result = await service.listTasksByStatusAsync(listId, 'ready', { limit: 3 })
    assert.equal(result.items.length, 3)
    assert.equal(result.truncated, true)

    const allResult = await service.listTasksByStatusAsync(listId, 'ready', { limit: 10 })
    assert.equal(allResult.items.length, 5)
    assert.equal(allResult.truncated, false)
  } finally {
    await db.close()
  }
})

test('listTasksByStatusAsync filters by assignedAgentId', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const listId = 'work::workspace-ws1'

    const agentA = await service.registerAgentInstance({ workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'sess-a' })
    const agentB = await service.registerAgentInstance({ workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'sess-b' })

    service.createTask({ listId, title: 'Assigned to A', status: 'draft', actorAgent: 'claude', metadata: { workspaceId: 'ws1', assignedAgentId: agentA.id } })
    service.createTask({ listId, title: 'Assigned to B', status: 'draft', actorAgent: 'claude', metadata: { workspaceId: 'ws1', assignedAgentId: agentB.id } })
    service.createTask({ listId, title: 'Unassigned', status: 'draft', actorAgent: 'claude', metadata: { workspaceId: 'ws1' } })

    const result = await service.listTasksByStatusAsync(listId, 'draft', { assignedAgentId: agentA.id })
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].title, 'Assigned to A')
    assert.equal(result.items[0].assignedAgentId, agentA.id)
  } finally {
    await db.close()
  }
})

test('listTasksByStatusAsync item shape includes required fields', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const listId = 'work::workspace-ws1'
    const agent = await service.registerAgentInstance({ workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'sess-1' })

    service.createTask({ listId, title: 'A task', status: 'draft', ownerAgent: 'claude', actorAgent: 'claude', metadata: { workspaceId: 'ws1', kind: 'bugfix', assignedAgentId: agent.id } })

    const result = await service.listTasksByStatusAsync(listId, 'draft')
    assert.equal(result.items.length, 1)
    const item = result.items[0]
    assert.ok(typeof item.id === 'string')
    assert.ok(typeof item.title === 'string')
    assert.ok(typeof item.status === 'string')
    assert.ok(typeof item.priority === 'number')
    assert.ok(typeof item.complexity === 'number')
    assert.ok(typeof item.updatedAt === 'string')
    assert.equal(item.kind, 'bugfix')
    assert.equal(item.assignedAgentId, agent.id)
    assert.equal(item.ownerAgent, 'claude')
  } finally {
    await db.close()
  }
})
