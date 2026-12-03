import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('leadView surfaces transport-dead agents and recovery suggestions', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: true,
    namespace: 'work',
    agentHeartbeatTtlMs: 300000,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })
  
  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    // 1. Register agent A
    const agentA = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev', 'lead'],
      sessionId: 'sess-a'
    })
    service.startRuntimeSession({ workspaceId: 'ws1', agentId: agentA.id, sessionId: 'sess-a' })
    
    // Ensure agentA is lead
    await service.setWorkspaceLeadAsync({
      workspaceId: 'ws1',
      agentId: agentA.id,
      actorAgentId: agentA.id,
      trigger: 'manual',
      reason: 'testing'
    })
    
    // 2. Register agent B
    const agentB = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-b'
    })
    service.startRuntimeSession({ workspaceId: 'ws1', agentId: agentB.id, sessionId: 'sess-b' })
    
    // 3. Assign task to Agent B
    const task = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Task B',
      status: 'ready',
      metadata: { 
        workspaceId: 'ws1', 
        requiredRoles: ['dev'],
        assignedAgentId: agentB.id,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    
    // 4. Mark Agent B as transport_dead (simulate unknown_session_id cleanup)
    await service.markAgentTransportDeadAsync('sess-b')
    
    // 5. Get leadView for Agent A (the lead)
    const myWork = await service.workspaceMyWork('ws1', agentA.id)
    const leadView = (myWork as any).leadView
    
    assert.ok(leadView, 'leadView should be present')
    assert.equal(leadView.liveAgents.length, 1, 'Only Agent A should be live')
    assert.equal(leadView.liveAgents[0].id, agentA.id)
    
    assert.ok(leadView.transportDeadAgents, 'transportDeadAgents bucket should exist')
    assert.equal(leadView.transportDeadAgents.length, 1, 'Agent B should be transport_dead')
    assert.equal(leadView.transportDeadAgents[0].id, agentB.id)
    assert.equal(leadView.transportDeadAgents[0].assignmentCount, 1)
    
    // 6. Verify staleAssignments suggestion for transport_dead agent
    assert.ok(leadView.staleAssignments, 'staleAssignments should exist')
    const suggestion = leadView.staleAssignments.find((s: any) => s.id === task.id)
    assert.ok(suggestion, 'Should have suggestion for task assigned to transport-dead agent')
    assert.equal(suggestion.assignedAgentId, agentB.id)
    assert.ok(suggestion.recoverySuggestion.includes('Transport dead'), 'Suggestion should mention Transport dead')
    
  } finally {
    await service.close()
    await db.close()
  }
})
