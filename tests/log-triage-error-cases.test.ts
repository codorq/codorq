import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot()
  } as any)
  return { db, service }
}

test('registerAgentInstance rejects callsign/displayName as workspaceId with actionable hint', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    await assert.rejects(
      () => service.registerAgentInstance({
        workspaceId: agent.displayName,
        family: 'claude',
        roles: ['dev']
      }),
      /callsign or display name/
    )
  } finally {
    await db.close()
  }
})

test('validateTaskAssignment allows expired assigned agent when active warm-start successor exists', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(agentA.id)

    // Register a warm-start successor
    await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { warmStartFrom: agentA.id }
    })

    // Creating a task assigned to the expired agent should succeed because successor exists
    assert.doesNotThrow(() =>
      service.createTask({
        listId: 'work::workspace-ws1',
        title: 'Test task',
        status: 'ready',
        metadata: {
          workspaceId: 'ws1',
          assignedAgentId: agentA.id,
          acceptanceCriteria: ['AC'],
          testPlan: ['TP']
        }
      })
    )
  } finally {
    await db.close()
  }
})

test('validateTaskAssignment rejects warm-start successor that lacks required roles', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(agentA.id)

    // Successor is a dev agent but task requires reviewer
    await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      metadata: { warmStartFrom: agentA.id }
    })

    assert.throws(
      () =>
        service.createTask({
          listId: 'work::workspace-ws1',
          title: 'Test task',
          status: 'ready',
          metadata: { workspaceId: 'ws1', assignedAgentId: agentA.id, requiredRoles: ['reviewer'] }
        }),
      /does not satisfy requiredRoles: reviewer/
    )
  } finally {
    await db.close()
  }
})

test('validateTaskAssignment rejects expired assigned agent with no warm-start successor', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(agentA.id)

    assert.throws(
      () =>
        service.createTask({
          listId: 'work::workspace-ws1',
          title: 'Test task',
          status: 'ready',
          metadata: { workspaceId: 'ws1', assignedAgentId: agentA.id }
        }),
      /Re-register the agent or re-assign/
    )
  } finally {
    await db.close()
  }
})

test('validateTaskAssignment includes actual roles in role-incompatible error message', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    assert.throws(
      () =>
        service.createTask({
          listId: 'work::workspace-ws1',
          title: 'Test task',
          status: 'ready',
          metadata: { workspaceId: 'ws1', assignedAgentId: agent.id, requiredRoles: ['reviewer'] }
        }),
      (err: Error) => {
        assert.match(err.message, /reviewer/)
        assert.match(err.message, /dev/)
        return true
      }
    )
  } finally {
    await db.close()
  }
})
