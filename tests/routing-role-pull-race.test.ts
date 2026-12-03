import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function makeService(heartbeatTtlMs = 300_000) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    agentHeartbeatTtlMs: heartbeatTtlMs
  })
  return { db, service }
}

function readyForRole(bootstrap: any, role: string): any[] {
  return [
    ...(bootstrap?.tasks?.assignedToMe || []),
    ...(bootstrap?.tasks?.readyForMyRoles?.[role] || [])
  ]
}

test('routing.assignedAgentId on ready task hides it from other agents in readyForMyRoles', async () => {
  const { db, service } = await makeService()
  try {
    const wsId = 'ws-routing-race-1'
    service.upsertWorkspace({ id: wsId, title: 'WS Routing Race 1', paths: ['/tmp'] })

    const devX = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const devY = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'] })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead-routed task',
      status: 'ready',
      actorAgent: 'claude',
      actorAgentId: lead.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify'],
        routing: {
          assignedAgentId: devX.id,
          assignedAt: new Date().toISOString()
        }
      }
    })

    const bootstrapX = await service.workspaceBootstrap(wsId, devX.id, { lite: true })
    const bootstrapY = await service.workspaceBootstrap(wsId, devY.id, { lite: true })

    assert.ok(
      readyForRole(bootstrapX, 'dev').some(t => t.id === task.id),
      'routed agent X should see the task in readyForMyRoles'
    )
    assert.ok(
      !readyForRole(bootstrapY, 'dev').some(t => t.id === task.id),
      'other agent Y must NOT see the task in readyForMyRoles while X is live'
    )
  } finally {
    await db.close()
  }
})

test('routing fallback releases task to other agents once routed agent is non-live past grace TTL', async () => {
  const { db, service } = await makeService()
  try {
    const wsId = 'ws-routing-race-2'
    service.upsertWorkspace({ id: wsId, title: 'WS Routing Race 2', paths: ['/tmp'] })

    const devX = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const devY = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'] })

    const pastGrace = new Date(Date.now() - 200_000).toISOString()
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stale-routed task',
      status: 'ready',
      actorAgent: 'claude',
      actorAgentId: lead.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify'],
        routing: {
          assignedAgentId: devX.id,
          assignedAt: pastGrace
        }
      }
    })

    service.unregisterAgentInstance(devX.id)

    const bootstrapY = await service.workspaceBootstrap(wsId, devY.id, { lite: true })

    assert.ok(
      readyForRole(bootstrapY, 'dev').some(t => t.id === task.id),
      'agent Y must see the task once X is non-live and grace TTL elapsed'
    )
  } finally {
    await db.close()
  }
})

test('clearing routing.assignedAgentId immediately releases task to role_pull', async () => {
  const { db, service } = await makeService()
  try {
    const wsId = 'ws-routing-race-3'
    service.upsertWorkspace({ id: wsId, title: 'WS Routing Race 3', paths: ['/tmp'] })

    const devX = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const devY = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'] })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Cleared-routing task',
      status: 'ready',
      actorAgent: 'claude',
      actorAgentId: lead.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify'],
        routing: {
          assignedAgentId: devX.id,
          assignedAt: new Date().toISOString()
        }
      }
    })

    const beforeClear = await service.workspaceBootstrap(wsId, devY.id, { lite: true })
    assert.ok(
      !readyForRole(beforeClear, 'dev').some(t => t.id === task.id),
      'Y must not see the task while routing is active'
    )

    service.updateTask({
      id: task.id,
      actorAgentId: lead.id,
      metadata: {
        ...task.metadata,
        routing: { assignedAgentId: null, assignedAt: null }
      }
    })

    const cleared = service['getTaskById'](task.id)
    assert.equal(
      cleared?.metadata?.assignedAgentId,
      undefined,
      'clearing routing.assignedAgentId must also clear canonical metadata.assignedAgentId'
    )

    const afterClear = await service.workspaceBootstrap(wsId, devY.id, { lite: true })
    assert.ok(
      readyForRole(afterClear, 'dev').some(t => t.id === task.id),
      'Y must see the task as soon as routing is cleared by the lead'
    )
  } finally {
    await db.close()
  }
})

test('06e1d26d 2026-05-18 race repro: lead-routed ready task does not appear in another agent role_pull', async () => {
  const { db, service } = await makeService()
  try {
    const wsId = 'ws-routing-race-repro'
    service.upsertWorkspace({ id: wsId, title: 'WS Routing Race Repro', paths: ['/tmp'] })

    const reviewer244 = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['reviewer'] })
    const reviewer249 = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer'] })

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Re-review task (route to 249, not 244)',
      status: 'ready',
      actorAgent: 'claude',
      actorAgentId: dev.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['re-review'],
        testPlan: ['verify']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: dev.id,
      metadata: {
        ...task.metadata,
        assignedAgentId: null,
        routing: {
          assignedAgentId: reviewer249.id,
          assignedAt: new Date().toISOString()
        }
      }
    })

    const bootstrap244 = await service.workspaceBootstrap(wsId, reviewer244.id, { lite: true })

    assert.ok(
      !readyForRole(bootstrap244, 'reviewer').some(t => t.id === task.id),
      'reviewer 244 must NOT see a task routed to 249 (same-eye bias prevention)'
    )

    const bootstrap249 = await service.workspaceBootstrap(wsId, reviewer249.id, { lite: true })
    assert.ok(
      readyForRole(bootstrap249, 'reviewer').some(t => t.id === task.id),
      'routed reviewer 249 must see the task'
    )
  } finally {
    await db.close()
  }
})


test('second same-status in_progress claim is rejected with current owner details', async () => {
  const { db, service } = await makeService()
  try {
    const wsId = 'ws-claim-concurrency'
    service.upsertWorkspace({ id: wsId, title: 'WS Claim Concurrency', paths: ['/tmp'] })

    const devA = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const devB = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Only one claimant wins',
      status: 'ready',
      actorAgent: 'claude',
      actorAgentId: devA.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['single owner'],
        testPlan: ['reject second claimant']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: devA.id })

    assert.throws(
      () => service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: devB.id }),
      new RegExp(`claim rejected: current status is in_progress; current owner is ${devA.displayName} .*${devA.id}`)
    )
  } finally {
    await db.close()
  }
})

test('active claim rejects when same-status assignment lease changes before write', async () => {
  const { db, service } = await makeService()
  try {
    const wsId = 'ws-claim-lease-cas'
    service.upsertWorkspace({ id: wsId, title: 'WS Claim Lease CAS', paths: ['/tmp'] })

    const devA = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const devB = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lease changes before claim write',
      status: 'ready',
      actorAgent: 'claude',
      actorAgentId: devA.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['single lease owner'],
        testPlan: ['reject stale claim']
      }
    })

    const originalGetTaskById = service['getTaskById'].bind(service)
    let injectedLeaseChange = false
    service['getTaskById'] = ((id: string) => {
      const stale = originalGetTaskById(id)
      if (id === task.id && !injectedLeaseChange) {
        injectedLeaseChange = true
        const metadata = {
          ...(stale?.metadata || {}),
          assignedAgentId: devB.id,
          assignedDisplayName: devB.displayName,
          routing: {
            ...((stale?.metadata?.routing as Record<string, unknown> | undefined) || {}),
            assignedAgentId: devB.id,
            assignedDisplayName: devB.displayName,
            assignedReason: 'lead-routed while stale claimant was starting'
          }
        }
        db.raw().prepare(`
          UPDATE tasks
          SET updated_at = ?, metadata_json = ?
          WHERE id = ?
        `).run('2099-01-01T00:00:00.000Z', JSON.stringify(metadata), task.id)
      }
      return stale
    }) as typeof service['getTaskById']

    try {
      assert.throws(
        () => service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: devA.id }),
        new RegExp(`claim rejected: current status is ready; current owner is ${devB.displayName} .*${devB.id}`)
      )
    } finally {
      service['getTaskById'] = originalGetTaskById as typeof service['getTaskById']
    }
    const latest = service['getTaskById'](task.id)
    assert.equal(latest?.status, 'ready')
    assert.equal(latest?.metadata?.assignedAgentId, devB.id)
  } finally {
    await db.close()
  }
})

test('second same-status review_in_progress claim is rejected with current owner details', async () => {
  const { db, service } = await makeService()
  try {
    const wsId = 'ws-review-claim-concurrency'
    service.upsertWorkspace({ id: wsId, title: 'WS Review Claim Concurrency', paths: ['/tmp'] })

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const reviewerA = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'] })
    const reviewerB = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['reviewer'] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Only one reviewer wins',
      status: 'ready',
      actorAgent: 'claude',
      actorAgentId: dev.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['single reviewer'],
        testPlan: ['reject second reviewer']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewerA.id })

    assert.throws(
      () => service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewerB.id }),
      new RegExp(`claim rejected: current status is review_in_progress; current owner is ${reviewerA.displayName} .*${reviewerA.id}`)
    )
  } finally {
    await db.close()
  }
})

test('second same-status qa_in_progress claim is rejected with current owner details', async () => {
  const { db, service } = await makeService()
  try {
    const wsId = 'ws-qa-claim-concurrency'
    service.upsertWorkspace({ id: wsId, title: 'WS QA Claim Concurrency', paths: ['/tmp'] })

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'] })
    const qaA = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['qa'] })
    const qaB = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['qa'] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Only one QA wins',
      status: 'ready',
      actorAgent: 'claude',
      actorAgentId: dev.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['single qa'],
        testPlan: ['reject second qa']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qaA.id })

    assert.throws(
      () => service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qaB.id }),
      new RegExp(`claim rejected: current status is qa_in_progress; current owner is ${qaA.displayName} .*${qaA.id}`)
    )
  } finally {
    await db.close()
  }
})
