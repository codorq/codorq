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

test('agent unregister and resume reclaim (clean exit)', async () => {
  const { db, service } = await setup()
  const wsId = 'ws1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS1', paths: ['/tmp'], namespace: 'work' })

  // 1. Register first instance
  const agent1 = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    metadata: { displayName: 'LogicalAgent1' }
  })
  assert.equal(agent1.logicalName, 'LogicalAgent1')

  // 2. Unregister with clean exit reason
  await service.unregisterAgentInstanceAsync(agent1.id, 'exit')

  const expired = await service.getAgentInstanceByIdAsync(agent1.id)
  assert.equal(expired?.status, 'expired')
  assert.equal(expired?.exitReason, 'exit')

  // 3. Register again with same logical name - should reclaim agent1.id
  const agent2 = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    metadata: { displayName: 'LogicalAgent1' }
  })

  assert.equal(agent2.id, agent1.id, 'Should have reclaimed the previous ID')
  assert.equal(agent2.status, 'active')

  await db.close()
})

test('agent unregister (crash) should not be prioritized over clean exit', async () => {
  const { db, service } = await setup()
  const wsId = 'ws2'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS2', paths: ['/tmp'], namespace: 'work' })

  // 1. Register and crash
  const agent1 = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    metadata: { displayName: 'LogicalAgent2' }
  })
  await service.unregisterAgentInstanceAsync(agent1.id, 'crash')

  // 2. Register and clean exit
  const agent2 = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    metadata: { displayName: 'LogicalAgent2' }
  })
  // Reclaim via display-name fallback is fine here since it's the only candidate
  // But wait, it actually reclaims agent1.id
  assert.equal(agent2.id, agent1.id) 
  
  await service.unregisterAgentInstanceAsync(agent2.id, 'exit')

  // 3. Register third instance - should prefer agent2.id (clean exit) over some other crashed one if it existed.
  // Actually, let's make it more explicit.
  const agentX = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    metadata: { displayName: 'LogicalAgentX' }
  })
  await service.unregisterAgentInstanceAsync(agentX.id, 'crash')

  const agentY = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    metadata: { displayName: 'LogicalAgentX' }
  })
  await service.unregisterAgentInstanceAsync(agentY.id, 'exit')

  const agentZ = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    metadata: { displayName: 'LogicalAgentX' }
  })

  assert.equal(agentZ.id, agentY.id, 'Should have reclaimed agentY (clean exit) over agentX (crash)')

  await db.close()
})
