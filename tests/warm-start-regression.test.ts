import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

test('fresh family agent does not inherit tasks from expired predecessor without explicit restart identity', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-warm-start'
    service.upsertWorkspace({
      id: wsId,
      title: 'Warm Start Test',
      paths: ['/tmp/ws-warm-start']
    })

    // 1. Register Predecessor (Agent A)
    const agentA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })

    // 2. Assign a task to Agent A
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Task for A',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agentA.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: agentA.id, actorAgent: 'claude' })

    // 3. Predecessor expires (simulated by updating status)
    // @ts-ignore - access private db for test setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(agentA.id)

    // 4. Register a new agent (Agent B) of the same family (claude)
    const agentB = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'different-session-id'
    })

    assert.notEqual(agentA.id, agentB.id, 'Should be a different agent instance')
    
    // 5. Check bootstrap for Agent B
    const bootstrap = await service.workspaceBootstrap(wsId, agentB.id, true)
    assert.ok(bootstrap?.tasks)
    const assigned = bootstrap.tasks.assignedToMe || []
    
    assert.equal(assigned.length, 0, 'Fresh agent should not inherit predecessor tasks without explicit restart identity')
    
    // 6. Verify DB state stays attached to the predecessor; no implicit task transfer.
    const persisted = service['getTaskById'](task.id)
    assert.ok(persisted, 'Task should be persisted')
    assert.equal(persisted.metadata?.assignedAgentId, agentA.id, 'Task row should remain assigned to predecessor')
    assert.equal(persisted.metadata?.assignmentRecoveredFrom, undefined)
    assert.equal(persisted.metadata?.assignmentRecoveredTo, undefined)
    await service.startRuntimeSessionAsync({
      agentId: agentB.id,
      workspaceId: wsId,
      sessionId: 'different-session-id'
    })

    // 7. Verify active-agent scenario: Agent C registers while Agent B is still active
    const agentC = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'yet-another-session'
    })
    
    const bootstrapC = await service.workspaceBootstrap(wsId, agentC.id, true)
    assert.ok(bootstrapC?.tasks)
    assert.ok(!bootstrapC.tasks.assignedToMe.some(t => t.id === task.id), 'Fresh agent C should not inherit predecessor work either')

  } finally {
    await db.close()
  }
})

test('warm-start should NOT cross agent families or violate roles', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-cross-family'
    service.upsertWorkspace({
      id: wsId,
      title: 'Cross Family Test',
      paths: ['/tmp/ws-cross-family']
    })

    const sessionId = 'claude-session'
    // Manually insert a session for Claude
    // @ts-ignore
    service['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)").run(sessionId, 'claude', new Date().toISOString(), new Date().toISOString())

    // 1. Register Claude Predecessor
    const agentClaude = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId
    })

    // 2. Assign task to Claude
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review Task',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agentClaude.id,
        requiredRoles: ['reviewer'],
        acceptanceCriteria: ['criteria'],
        testPlan: ['test plan']
      }
    })

    // 3. Claude's session becomes stale (simulated by aging the updated_at)
    const staleTime = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    // @ts-ignore
    service['db'].prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(staleTime, sessionId)

    // 4. Register Gemini agent (different family)
    // This will trigger expireStaleAgents, which should recover Claude's tasks.
    const agentGemini = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev', 'reviewer'],
      sessionId: 'antigravity-session'
    })

    // 5. Fix Finding 6e75e8d3: Verify task was NOT reassigned to Gemini
    const persisted = service['getTaskById'](task.id)
    assert.notEqual(persisted?.metadata?.assignedAgentId, agentGemini.id, 'Task should NOT be reassigned to different family')
    
    // Task should have been unassigned and moved to ready
    assert.equal(persisted?.metadata?.assignedAgentId, undefined, 'Task should be unassigned')
    assert.equal(persisted?.status, 'ready', 'Task status should be ready after recovery to different family')

  } finally {
    await db.close()
  }
})

test('warm-start should respect requiredRoles even within same family', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-role-mismatch'
    service.upsertWorkspace({
      id: wsId,
      title: 'Role Mismatch Test',
      paths: ['/tmp/ws-role-mismatch']
    })

    const sessionId = 'claude-reviewer-session'
    // Manually insert a session
    // @ts-ignore
    service['db'].prepare("INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)").run(sessionId, 'claude', new Date().toISOString(), new Date().toISOString())

    // 1. Register Claude Reviewer
    const agentA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId
    })

    // 2. Assign task requiring 'reviewer'
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review Only Task',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agentA.id,
        requiredRoles: ['reviewer'],
        acceptanceCriteria: ['criteria'],
        testPlan: ['test plan']
      }
    })

    // 3. Reviewer's session becomes stale
    const staleTime = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    // @ts-ignore
    service['db'].prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(staleTime, sessionId)

    // 4. Register Claude Dev (lacks 'reviewer' role)
    const agentB = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'claude-dev-session'
    })

    // 5. Verify task was NOT reassigned to Agent B (role mismatch)
    const persisted = service['getTaskById'](task.id)
    assert.notEqual(persisted?.metadata?.assignedAgentId, agentB.id, 'Task should NOT be reassigned to agent with wrong role')
    assert.equal(persisted?.metadata?.assignedAgentId, undefined, 'Task should be unassigned')
    assert.equal(persisted?.status, 'ready', 'Task status should be ready after role-mismatch recovery')

  } finally {
    await db.close()
  }
})
