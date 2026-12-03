import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'

test('agent pause/resume state, scheduler exclusion, assignment constraints, and workspaceMyWork rejection', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: true,
    namespace: 'work',
    agentHeartbeatTtlMs: 2000, // 2 seconds
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })

  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // Register paused agent (family: 'claude' so it's not quota blocked by default in test)
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess1',
      metadata: { paused: true }
    })
    service.startRuntimeSession({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess1'
    })

    // Register stale agent
    const staleAgent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-stale'
    })
    service.startRuntimeSession({
      workspaceId: 'ws1',
      agentId: staleAgent.id,
      sessionId: 'sess-stale'
    })

    // 1. workspaceMyWork Rejection
    const myWorkResult = await service.workspaceMyWork('ws1', agent.id)
    assert.equal(myWorkResult.ok, false)
    assert.equal(myWorkResult.errorCode, 'agent_paused')

    // 2. Direct Task Assignment Rejection unless forced
    // Attempting to create a task assigned directly to the paused agent should fail
    assert.throws(() => {
      service.createTask({
        listId: 'work::workspace-ws1',
        title: 'Paused Direct Task',
        status: 'ready',
        metadata: {
          workspaceId: 'ws1',
          requiredRoles: ['dev'],
          assignedAgentId: agent.id,
          acceptanceCriteria: ['AC1'],
          testPlan: ['TP1']
        }
      })
    }, /is paused/)

    // Try again with forceAssignment: true
    const forcedTask = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Forced Direct Task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        forceAssignment: true,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    assert.ok(forcedTask)
    assert.equal((forcedTask.metadata as any).assignedAgentId, agent.id)

    // 3. Scheduler candidate exclusion
    const graphData = {
      list: null,
      tasks: [
        {
          id: 'task-role-ready',
          title: 'Role Ready Task',
          status: 'ready',
          priority: 1,
          complexity: 3,
          metadata: { workspaceId: 'ws1', requiredRoles: ['dev'] },
          blockedBy: [],
          dependsOn: []
        }
      ],
      dependencies: []
    } as any

    const candidate = selectRoleReadyWakeCandidate({
      task: graphData.tasks[0],
      graph: graphData,
      workspace: { leadAgentId: undefined },
      bindings: [
        {
          id: 'binding-1',
          workspaceId: 'ws1',
          agentId: agent.id,
          sessionId: 'sess1',
          status: 'live',
          tmuxSessionName: 'tns-codorq',
          tmuxWindowIndex: 0,
          tmuxPaneIndex: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        } as any
      ],
      agents: [agent],
      agentRoutingScores: new Map([[agent.id, 3]]),
      occupiedAgentIds: new Set()
    })
    // Candidate should be null because the agent is paused
    assert.equal(candidate, null)

    // 4. Stale Recovery Bypass
    // Add a stale agent who had a task, and try to recover it.
    // The only other active agent is our paused agent, so recovery should not find a target.
    const staleTask = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Stale Task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        assignedAgentId: staleAgent.id,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    // Force transition to in_progress
    db.raw().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(
      'in_progress',
      JSON.stringify({
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        assignedAgentId: staleAgent.id,
        routing: {
          assignedAgentId: staleAgent.id,
          implementationAssignedAgentId: staleAgent.id,
          requiredRoles: ['dev'],
          implementationRequiredRoles: ['dev']
        }
      }),
      staleTask.id
    )

    // Backdate the stale session heartbeat
    const oldDate = new Date(Date.now() - 10000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(oldDate, 'sess-stale')

    // Run stale agent recovery
    await service.expireAllStaleAgents()
    const staleTaskAfter = await service.getTaskDetailAsync(staleTask.id)
    // Should return to its stage queue (no active unpaused candidate available since `agent` is paused)
    assert.equal(staleTaskAfter?.status, 'ready')
    assert.equal((staleTaskAfter?.metadata as any).assignedAgentId, undefined)
    assert.equal((staleTaskAfter?.metadata as any).blockedReason, undefined)

  } finally {
    await service.close()
    await db.close()
  }
})

test('agent resume restores eligibility', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: true,
    namespace: 'work',
    agentHeartbeatTtlMs: 10000,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })

  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // Register paused agent
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess1',
      metadata: { paused: true }
    })
    service.startRuntimeSession({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess1'
    })

    // Verify workspaceMyWork fails
    let myWorkResult = await service.workspaceMyWork('ws1', agent.id)
    assert.equal(myWorkResult.ok, false)

    // Update metadata to resume (paused: false)
    await service.updateAgentInstanceAsync({ agentId: agent.id, metadata: { paused: false } })

    // Verify workspaceMyWork succeeds now
    myWorkResult = await service.workspaceMyWork('ws1', agent.id)
    assert.equal(myWorkResult.ok, true)

    // Verify candidate selection succeeds now
    const graphData = {
      list: null,
      tasks: [
        {
          id: 'task-role-ready',
          title: 'Role Ready Task',
          status: 'ready',
          priority: 1,
          complexity: 3,
          metadata: { workspaceId: 'ws1', requiredRoles: ['dev'] },
          blockedBy: [],
          dependsOn: []
        }
      ],
      dependencies: []
    } as any

    const updatedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    const candidate = selectRoleReadyWakeCandidate({
      task: graphData.tasks[0],
      graph: graphData,
      workspace: { leadAgentId: undefined },
      bindings: [
        {
          id: 'binding-1',
          workspaceId: 'ws1',
          agentId: agent.id,
          sessionId: 'sess1',
          status: 'live',
          tmuxSessionName: 'tns-codorq',
          tmuxWindowIndex: 0,
          tmuxPaneIndex: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        } as any
      ],
      agents: [updatedAgent!],
      agentRoutingScores: new Map([[agent.id, 3]]),
      occupiedAgentIds: new Set()
    })
    assert.ok(candidate)
    assert.equal(candidate.agent.id, agent.id)

  } finally {
    await service.close()
    await db.close()
  }
})
