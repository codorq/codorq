import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import { MemoryService } from '../src/core/service.js'
import { partialServiceOptions } from './support/service-options.js'

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  return { db, service }
}

test('workspace pause/drain blocks new registrations and claims', async () => {
  const { db, service } = await setup()
  const wsId = 'ws-maint'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS Maint', paths: ['/tmp'], namespace: 'work' })

  // 1. Register agent while active and start session
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev']
  })
  service.startRuntimeSession({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'test-session-pause'
  })

  // 2. Set to paused
  await service.setWorkspaceStatusAsync(wsId, 'paused')

  // 3. Attempt registration - should fail
  await assert.rejects(
    service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev']
    }),
    /is in maintenance mode \(paused\)/
  )

  // 4. Attempt task claim - should fail
  const listId = `work::workspace-${wsId}`
  const task = await service.createTask({
    listId,
    title: 'Test Task',
    status: 'ready',
    metadata: { 
      workspaceId: wsId,
      acceptanceCriteria: ['Must pass'],
      testPlan: ['Must test'],
      requiredRoles: ['dev']
    }
  })
  
  await assert.rejects(
    service.updateTaskAsync({
      id: task.id,
      status: 'in_progress',
      actorAgentId: agent.id
    }),
    /is in maintenance mode \(paused\)/
  )

  // 5. Check idle report
  const report = await service.workspaceIdleReport(wsId)
  assert.ok(report.maintenanceMode)
  assert.equal(report.maintenanceMode.status, 'paused')
  assert.equal(report.maintenanceMode.isDrained, false) // agent is still live but idle

  await db.close()
})

test('workspace draining allows existing agents but report shows drain status', async () => {
  const { db, service } = await setup()
  const wsId = 'ws-drain'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS Drain', paths: ['/tmp'], namespace: 'work' })

  // 1. Register agent while active and start session to make it live
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev']
  })
  service.startRuntimeSession({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'test-session-drain'
  })

  // 2. Set to draining
  await service.setWorkspaceStatusAsync(wsId, 'draining')

  // 3. Check idle report - should NOT be drained yet
  const report1 = await service.workspaceIdleReport(wsId)
  assert.ok(report1.maintenanceMode)
  assert.equal(report1.maintenanceMode.status, 'draining')
  assert.equal(report1.maintenanceMode.activeAgentCount, 1)
  assert.equal(report1.maintenanceMode.isDrained, false)

  // 4. Unregister agent
  await service.unregisterAgentInstanceAsync(agent.id, 'exit')

  // 5. Check idle report - should be drained now
  const report2 = await service.workspaceIdleReport(wsId)
  assert.equal(report2.maintenanceMode?.isDrained, true)

  await db.close()
})
