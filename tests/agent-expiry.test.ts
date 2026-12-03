import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('agent automatic expiry and task recovery', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: true,
    namespace: 'work',
    agentHeartbeatTtlMs: 2000, // 2 seconds for test
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })
  
  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    // Register agent
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    service.startRuntimeSession({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess1'
    })
    
    // Create an in-progress task
    const task = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'In Progress Task',
      status: 'ready',
      metadata: { 
        workspaceId: 'ws1', 
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    service.updateTask({
      id: task.id,
      status: 'in_progress',
      metadata: { assignedAgentId: agent.id },
      actorAgentId: agent.id
    })
    
    // Verify agent is active
    const agentBefore = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(agentBefore?.status, 'active')
    
    // Backdate session heartbeat
    const oldDate = new Date(Date.now() - 10000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldDate, 'sess1')
    
    // Run sweep
    await service.expireAllStaleAgents()
    
    // Verify agent is expired
    const agentAfter = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(agentAfter?.status, 'expired')
    
    // Verify task is demoted back to its stage queue (since no replacement exists)
    const taskAfter = await service.getTaskDetailAsync(task.id)
    assert.equal(taskAfter?.status, 'ready')
    const meta = taskAfter?.metadata as any
    assert.equal(meta.assignedAgentId, undefined, 'assignedAgentId should be cleared')
    assert.equal(meta.blockedReason, undefined, 'blockedReason should not be set')
    assert.ok(meta.assignmentRecoveredAt, 'recovery timestamp should be set')
    
  } finally {
    await service.close()
    await db.close()
  }
})

test('expired agent re-registration reclaims ID', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: true,
    namespace: 'work',
    agentHeartbeatTtlMs: 2000,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })
  
  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    
    // Manually expire
    db.raw().prepare('UPDATE agent_instances SET status = \'expired\' WHERE id = ?').run(agent.id)
    
    // Re-register with same session
    const reclaimed = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    
    assert.equal(reclaimed.id, agent.id)
    assert.equal(reclaimed.status, 'active')
    
  } finally {
    await service.close()
    await db.close()
  }
})
