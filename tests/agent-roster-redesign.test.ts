import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'

async function setup() {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  return { db, service }
}

test('extended agents API returns task summary and queue depth', async (t) => {
  const { service, db } = await setup()
  
  const wsId = 'ws1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS1', paths: ['/'] })
  
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  const sessionId = 'session-123'
  await service.startRuntimeSessionAsync({ agentId: agent.id, workspaceId: wsId, sessionId })

  // 1. Create an in_progress task for the agent
  const task1 = await service.createTaskAsync({
    listId: 'work::workspace-' + wsId,
    title: 'Active Task',
    status: 'ready',
    metadata: { workspaceId: wsId, acceptanceCriteria: ['ac'], testPlan: ['tp'], ownerAgent: 'claude', assignedAgentId: agent.id }
  })
  await service.updateTaskAsync({ id: task1.id, status: 'in_progress', actorAgentId: agent.id })

  // 2. Create 2 ready tasks for the agent
  await service.createTaskAsync({
    listId: 'work::workspace-' + wsId,
    title: 'Ready 1',
    status: 'ready',
    metadata: { workspaceId: wsId, acceptanceCriteria: ['ac'], testPlan: ['tp'], assignedAgentId: agent.id }
  })
  await service.createTaskAsync({
    listId: 'work::workspace-' + wsId,
    title: 'Ready 2',
    status: 'ready',
    metadata: { workspaceId: wsId, acceptanceCriteria: ['ac'], testPlan: ['tp'], assignedAgentId: agent.id }
  })
  await service.updateAgentInstanceAsync({ agentId: agent.id, metadata: { paused: true } })

  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })

  try {
    const res = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents?namespace=work`)
    assert.equal(res.status, 200)
    const body = await res.json() as any
    assert.ok(body.ok)
    
    const agentEntry = body.agents.find((a: any) => a.id === agent.id)
    assert.ok(agentEntry, 'Agent should be in the list')
    assert.equal(agentEntry.currentTaskTitle, 'Active Task')
    assert.equal(agentEntry.queueDepth, 2)
    assert.ok(agentEntry.updatedAt, 'Should have heartbeat updatedAt')
    assert.equal(agentEntry.status, 'active')
    assert.equal(agentEntry.sessionId, sessionId)
    assert.equal(agentEntry.paused, true)
    assert.equal(agentEntry.metadata.paused, true)

  } finally {
    await runtime.close()
    await db.close()
  }
})

test('extended agents API omits an expired provider-capacity pause', async () => {
  const { service, db } = await setup()
  const wsId = 'ws-expired-capacity-roster'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Expired capacity roster', paths: ['/tmp/expired-capacity-roster'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'] })
  await service.reportProviderCapacityAsync({
    workspaceId: wsId,
    agentId: agent.id,
    output: 'Individual quota limit reached; reset in 1 hour.',
    detectedAtMs: Date.now() - 2 * 60 * 60 * 1000,
    source: 'bound_pane_capture'
  })

  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  try {
    const res = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents?namespace=work`)
    assert.equal(res.status, 200)
    const body = await res.json() as any
    const agentEntry = body.agents.find((entry: any) => entry.id === agent.id)
    assert.ok(agentEntry)
    assert.equal(agentEntry.capacitySuppression, undefined)
  } finally {
    await runtime.close()
    await db.close()
  }
})
