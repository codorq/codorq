import test from 'node:test'
import assert from 'node:assert/strict'
import { roleSatisfies, agentSatisfiesRequiredRoles, type AgentRole } from '../src/agents.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('roleSatisfies logic matrix', () => {
  // dev umbrella
  assert.ok(roleSatisfies('dev', ['dev']))
  assert.ok(roleSatisfies('frontend_dev', ['dev']))
  assert.ok(roleSatisfies('backend_dev', ['dev']))
  
  // specialists
  assert.ok(roleSatisfies('frontend_dev', ['frontend_dev']))
  assert.ok(roleSatisfies('docs_dev', ['docs_dev']))
  assert.ok(roleSatisfies('maintenance_dev', ['maintenance_dev']))
  assert.ok(!roleSatisfies('dev', ['frontend_dev']))
  assert.ok(!roleSatisfies('dev', ['docs_dev']))
  assert.ok(!roleSatisfies('dev', ['maintenance_dev']))
  assert.ok(!roleSatisfies('backend_dev', ['frontend_dev']))
  
  assert.ok(roleSatisfies('backend_dev', ['backend_dev']))
  assert.ok(!roleSatisfies('dev', ['backend_dev']))
  assert.ok(!roleSatisfies('frontend_dev', ['backend_dev']))
  assert.ok(!roleSatisfies('docs_dev', ['backend_dev']))
  assert.ok(!roleSatisfies('maintenance_dev', ['backend_dev']))
  
  // specialist ortho-ness
  assert.ok(!roleSatisfies('backend_dev', ['frontend_dev']), 'frontend_dev should NOT satisfy backend_dev')
  assert.ok(!roleSatisfies('frontend_dev', ['backend_dev']), 'backend_dev should NOT satisfy frontend_dev')
  assert.ok(!roleSatisfies('docs_dev', ['frontend_dev']), 'frontend_dev should NOT satisfy docs_dev')
  assert.ok(!roleSatisfies('frontend_dev', ['docs_dev']), 'docs_dev should NOT satisfy frontend_dev')
  assert.ok(!roleSatisfies('docs_dev', ['backend_dev']), 'backend_dev should NOT satisfy docs_dev')
  assert.ok(!roleSatisfies('backend_dev', ['docs_dev']), 'docs_dev should NOT satisfy backend_dev')
  assert.ok(!roleSatisfies('maintenance_dev', ['docs_dev']), 'docs_dev should NOT satisfy maintenance_dev')
  assert.ok(!roleSatisfies('docs_dev', ['maintenance_dev']), 'maintenance_dev should NOT satisfy docs_dev')
  assert.ok(!roleSatisfies('maintenance_dev', ['frontend_dev']), 'frontend_dev should NOT satisfy maintenance_dev')
  assert.ok(!roleSatisfies('backend_dev', ['maintenance_dev']), 'maintenance_dev should NOT satisfy backend_dev')

  // independent roles
  assert.ok(roleSatisfies('reviewer', ['reviewer']))
  assert.ok(!roleSatisfies('reviewer', ['dev']))
  assert.ok(!roleSatisfies('dev', ['reviewer']))
  
  assert.ok(roleSatisfies('qa', ['qa']))
  assert.ok(!roleSatisfies('qa', ['dev']))
  
  assert.ok(roleSatisfies('lead', ['lead']))
  assert.ok(!roleSatisfies('lead', ['dev']))
})

test('agentSatisfiesRequiredRoles multi-role check', () => {
  const roles: AgentRole[] = ['dev']
  assert.ok(agentSatisfiesRequiredRoles(roles, ['dev']))
  assert.ok(agentSatisfiesRequiredRoles(roles, ['frontend_dev']))
  assert.ok(agentSatisfiesRequiredRoles(roles, ['backend_dev']))
  assert.ok(agentSatisfiesRequiredRoles(roles, ['dev', 'reviewer'])) // any matches
  assert.ok(!agentSatisfiesRequiredRoles(roles, ['reviewer', 'qa']))
  assert.ok(!agentSatisfiesRequiredRoles(['docs_dev'], ['dev']))
  assert.ok(agentSatisfiesRequiredRoles(['docs_dev'], ['docs_dev']))
  assert.ok(!agentSatisfiesRequiredRoles(['maintenance_dev'], ['dev']))
  assert.ok(agentSatisfiesRequiredRoles(['maintenance_dev'], ['maintenance_dev']))
  
  assert.ok(agentSatisfiesRequiredRoles(['frontend_dev'], ['frontend_dev']))
  assert.ok(!agentSatisfiesRequiredRoles(['frontend_dev'], ['dev']))
})

test('dev agent can be assigned specialist tasks', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    
    // This should NOT throw
    const task = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Frontend Task',
      status: 'ready',
      metadata: { 
        workspaceId: 'ws1', 
        requiredRoles: ['frontend_dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    
    assert.equal(task.metadata?.assignedAgentId, dev.id)
    
    // specialist cannot take backend task
    const feDev = await service.registerAgentInstance({
        workspaceId: 'ws1',
        family: 'antigravity',
        roles: ['frontend_dev'],
        sessionId: 'sess2'
    })
    
    await assert.rejects(async () => {
        await service.updateTask({
            id: task.id,
            metadata: { 
                requiredRoles: ['backend_dev'],
                assignedAgentId: feDev.id 
            }
        })
    }, /does not satisfy requiredRoles/)
    
  } finally {
    await db.close()
  }
})

test('workspace_my_work surfaces specialist tasks to generalist dev', async () => {
    const db = await createTestMemoryDb()
    const service = new MemoryService(db)
    try {
      service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
      const dev = await service.registerAgentInstance({
        workspaceId: 'ws1',
        family: 'antigravity',
        roles: ['dev'],
        sessionId: 'sess1'
      })
      await service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: dev.id,
        sessionId: 'sess1'
      })
      
      service.createTask({
        listId: 'work::workspace-ws1',
        title: 'Backend Task',
        status: 'ready',
        metadata: { 
          workspaceId: 'ws1', 
          requiredRoles: ['backend_dev'],
          acceptanceCriteria: ['AC1'],
          testPlan: ['TP1']
        }
      })
      
      const myWork = await service.workspaceMyWork('ws1', dev.id)
      assert.ok(myWork.ok)
      const work = myWork as any
      
    assert.ok(work.readyForMyRoles['backend_dev'], 'dev agent should see backend_dev tasks')
    assert.equal(work.readyForMyRoles['backend_dev'].length, 1)
    assert.equal(work.readyForMyRoles['backend_dev'][0].title, 'Backend Task')
      
    } finally {
      await db.close()
    }
})

test('workspace_my_work surfaces tasks with NO required roles to dev', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: dev.id,
      sessionId: 'sess1'
    })
    
    await service.createTask({
      listId: 'work::workspace-ws1',
      title: 'General Task',
      status: 'ready',
      metadata: { 
        workspaceId: 'ws1',
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1'],
        requiredRoles: ['dev']
      }
    })
    
    const myWork = await service.workspaceMyWork('ws1', dev.id)
    const work = myWork as any
    assert.ok(work.readyForMyRoles['dev'], 'dev agent should see tasks with no roles in dev lane')
    assert.equal(work.readyForMyRoles['dev'][0].title, 'General Task')

    // QA agent should NOT see general tasks in their lane
    const qa = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'sess3'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: qa.id,
      sessionId: 'sess2'
    })
    const qaWork = await service.workspaceMyWork('ws1', qa.id) as any
    assert.ok(!qaWork.readyForMyRoles['qa'], 'qa agent should NOT see general tasks')

  } finally {
    await db.close()
  }
})

test('workspace_my_work surfaces docs_dev tasks to docs agent', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    const docs = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['docs_dev'],
      sessionId: 'sess2'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: docs.id,
      sessionId: 'sess2'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: dev.id,
      sessionId: 'sess1'
    })

    service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Docs Task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['docs_dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })

    const docsWork = await service.workspaceMyWork('ws1', docs.id)
    const myDocsWork = docsWork as any
    assert.ok(myDocsWork.readyForMyRoles['docs_dev'], 'docs_dev agent should see docs_dev tasks')
    assert.equal(myDocsWork.readyForMyRoles['docs_dev'][0].title, 'Docs Task')

    // Operator ruling 2026-08-13 (task 87c39fef): dev is ELIGIBLE for docs_dev
    // work — the role-pull queue is the degradation path when no specialist is
    // live. Ranking (specialist preferred) is covered by role-subsumption-ranking.
    const devWork = await service.workspaceMyWork('ws1', dev.id)
    const myDevWork = devWork as any
    assert.ok(myDevWork.readyForMyRoles['docs_dev'], 'dev must see docs_dev tasks via the umbrella')

  } finally {
    await db.close()
  }
})

test('workspace_my_work surfaces maintenance_dev tasks to the specialist and to the dev umbrella, not to other specialists', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    const docs = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['docs_dev'],
      sessionId: 'sess2'
    })
    const maintenance = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['maintenance_dev'],
      sessionId: 'sess3'
    })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws1', agentId: dev.id, sessionId: 'sess1' })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws1', agentId: docs.id, sessionId: 'sess2' })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws1', agentId: maintenance.id, sessionId: 'sess3' })

    service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Maintenance Task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['maintenance_dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })

    const maintenanceWork = await service.workspaceMyWork('ws1', maintenance.id) as any
    assert.ok(maintenanceWork.readyForMyRoles['maintenance_dev'], 'maintenance_dev agent should see maintenance_dev tasks')
    assert.equal(maintenanceWork.readyForMyRoles['maintenance_dev'][0].title, 'Maintenance Task')

    // Operator ruling 2026-08-13 (task 87c39fef): the dev umbrella is eligible;
    // specialists stay orthogonal to each other.
    const devWork = await service.workspaceMyWork('ws1', dev.id) as any
    assert.ok(devWork.readyForMyRoles['maintenance_dev'], 'dev must see maintenance_dev tasks via the umbrella')

    const docsWork = await service.workspaceMyWork('ws1', docs.id) as any
    assert.ok(!docsWork.readyForMyRoles['maintenance_dev'], 'docs_dev should not see maintenance_dev tasks')
  } finally {
    await db.close()
  }
})

test('roleBrief allows generalist to access specialist brief', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess1'
    })
    const docs = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['docs_dev'],
      sessionId: 'sess2'
    })
    const maintenance = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['maintenance_dev'],
      sessionId: 'sess3'
    })
    
    // dev should be able to get frontend_dev brief
    const brief = await service.roleBrief('ws1', 'frontend_dev', dev.id)
    assert.ok(brief)
    assert.equal(brief.role, 'frontend_dev')
    const docsBrief = await service.roleBrief('ws1', 'docs_dev', docs.id)
    assert.ok(docsBrief)
    assert.equal(docsBrief.role, 'docs_dev')
    const maintenanceBrief = await service.roleBrief('ws1', 'maintenance_dev', maintenance.id)
    assert.ok(maintenanceBrief)
    assert.equal(maintenanceBrief.role, 'maintenance_dev')

    // qa should NOT be able to get dev brief
    const qa = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'sess4'
    })
    await assert.rejects(async () => {
      await service.roleBrief('ws1', 'dev', qa.id)
    }, /does not satisfy dev/)
    // Operator ruling 2026-08-13 (task 87c39fef): dev is eligible for docs_dev and
    // maintenance_dev work, so it must be able to read the matching role briefs.
    const devDocsBrief = await service.roleBrief('ws1', 'docs_dev', dev.id)
    assert.ok(devDocsBrief)
    assert.equal(devDocsBrief.role, 'docs_dev')
    const devMaintenanceBrief = await service.roleBrief('ws1', 'maintenance_dev', dev.id)
    assert.ok(devMaintenanceBrief)
    assert.equal(devMaintenanceBrief.role, 'maintenance_dev')

  } finally {
    await db.close()
  }
})
