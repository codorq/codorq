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

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  return { db, service }
}

test('workspace_my_work attaches leadView only when caller is lead', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-view-1'
    service.upsertWorkspace({ id: wsId, title: 'Lead View 1', paths: ['/tmp/lead-view-1'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({
      agentId: lead.id,
      workspaceId: wsId,
      sessionId: 'lead-live'
    })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: dev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    const leadWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(leadWork.ok, true)
    assert.ok(leadWork.leadView, 'lead caller must receive leadView')
    assert.ok(Array.isArray(leadWork.leadView!.liveAgents))
    assert.ok(Array.isArray(leadWork.leadView!.staleAssignments))
    assert.ok(Array.isArray(leadWork.leadView!.unrouted))

    const devWork = await service.workspaceMyWork(wsId, dev.id)
    assert.equal(devWork.ok, true)
    assert.equal(devWork.leadView, undefined, 'non-lead caller must not receive leadView')
  } finally {
    await db.close()
  }
})

test('leadView.openWork reports a bounded open-work stage snapshot for routine sweeps', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-view-openwork'
    service.upsertWorkspace({ id: wsId, title: 'Lead View OpenWork', paths: ['/tmp/lead-view-openwork'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })

    const listId = `work::workspace-${wsId}`
    for (let i = 0; i < 3; i++) {
      service.createTask({
        listId,
        title: `Open ready task ${i}`,
        status: 'ready',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
      })
    }
    // Executable draft: counted separately from the active-stage byStatus totals.
    service.createTask({
      listId,
      title: 'Executable draft task',
      status: 'draft',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })

    const leadWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(leadWork.ok, true)
    const openWork = leadWork.leadView!.openWork
    assert.ok(openWork, 'leadView must include a bounded openWork snapshot')
    assert.equal(openWork!.byStatus.ready, 3)
    // draft is not an active stage, so it is excluded from byStatus/total
    assert.equal(openWork!.byStatus.draft, undefined)
    assert.equal(openWork!.total, 3)
    assert.equal(typeof openWork!.executableDrafts, 'number')
    assert.deepEqual(openWork!.truncatedBuckets, [], 'small buckets are not truncated')
  } finally {
    await db.close()
  }
})

test('leadView.liveAgents excludes agents without a live runtime session', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-view-2'
    service.upsertWorkspace({ id: wsId, title: 'Lead View 2', paths: ['/tmp/lead-view-2'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({
      agentId: lead.id,
      workspaceId: wsId,
      sessionId: 'lead-live'
    })

    const liveDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: liveDev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    // registered but no runtime session -> not live
    const deadDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev']
    })

    const leadWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(leadWork.ok, true)
    const liveIds = new Set(leadWork.leadView!.liveAgents.map((a) => a.id))
    assert.ok(liveIds.has(lead.id), 'lead is live')
    assert.ok(liveIds.has(liveDev.id), 'live dev is included')
    assert.ok(!liveIds.has(deadDev.id), 'dead dev must be excluded')

    const liveDevEntry = leadWork.leadView!.liveAgents.find((a) => a.id === liveDev.id)
    assert.ok(liveDevEntry)
    assert.equal(liveDevEntry!.family, 'codex')
    assert.deepEqual(liveDevEntry!.roles, ['dev'])
  } finally {
    await db.close()
  }
})

test('leadView.staleAssignments lists tasks whose assignedAgentId is not live', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-view-3'
    service.upsertWorkspace({ id: wsId, title: 'Lead View 3', paths: ['/tmp/lead-view-3'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({
      agentId: lead.id,
      workspaceId: wsId,
      sessionId: 'lead-live'
    })

    const liveDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: liveDev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    const deadDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev']
    })

    const listId = `work::workspace-${wsId}`
    const aliveTask = service.createTask({
      listId,
      title: 'Owned by live agent',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: liveDev.id
      }
    })
    const staleTask = service.createTask({
      listId,
      title: 'Owned by dead agent',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: deadDev.id
      }
    })
    service.updateTask({ id: staleTask.id, status: 'in_progress', actorAgentId: deadDev.id, actorAgent: 'antigravity' })

    const cancelledTask = service.createTask({
      listId,
      title: 'Cancelled task with dead owner ignored',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: deadDev.id
      }
    })
    service.updateTask({ id: cancelledTask.id, status: 'cancelled', actorAgentId: deadDev.id, actorAgent: 'antigravity' })

    const leadWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(leadWork.ok, true)
    const stale = leadWork.leadView!.staleAssignments
    const staleIds = new Set(stale.map((s) => s.id))
    assert.ok(staleIds.has(staleTask.id), 'task with dead assignee must surface in staleAssignments')
    assert.ok(!staleIds.has(aliveTask.id), 'task with live assignee must NOT be stale')
    assert.ok(!staleIds.has(cancelledTask.id), 'cancelled tasks must not appear in staleAssignments')

    const staleEntry = stale.find((s) => s.id === staleTask.id)!
    assert.equal(staleEntry.assignedAgentId, deadDev.id)
    assert.equal(staleEntry.status, 'in_progress')
  } finally {
    await db.close()
  }
})

test('leadView.staleAssignments normalizes legacy priority 5 as highest urgency', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-view-legacy-priority'
    service.upsertWorkspace({ id: wsId, title: 'Lead View Legacy Priority', paths: ['/tmp/ws-lead-view-legacy-priority'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({
      agentId: lead.id,
      workspaceId: wsId,
      sessionId: 'lead-live'
    })

    const deadDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })

    const listId = `work::workspace-${wsId}`
    const staleLegacy = service.createTask({
      listId,
      title: 'Legacy priority 5 task',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: deadDev.id
      }
    })
    db.raw().exec('PRAGMA ignore_check_constraints = ON')
    db.raw().prepare('UPDATE tasks SET priority = ? WHERE id = ?').run(5, staleLegacy.id)

    const staleNormal = service.createTask({
      listId,
      title: 'Lower urgency task',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: deadDev.id
      }
    })

    const leadWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(leadWork.ok, true)

    const stale = leadWork.leadView!.staleAssignments
    assert.equal(stale.length, 2)
    assert.equal(stale[0].id, staleLegacy.id)
    assert.equal(stale[1].id, staleNormal.id)
  } finally {
    await db.close()
  }
})

test('leadView.activeDeliveries normalizes legacy priority 5 as highest urgency', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-view-legacy-delivery'
    service.upsertWorkspace({ id: wsId, title: 'Lead View Legacy Delivery', paths: ['/tmp/ws-lead-view-legacy-delivery'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({
      agentId: lead.id,
      workspaceId: wsId,
      sessionId: 'lead-live'
    })

    const listId = `work::workspace-${wsId}`
    const activeDeliveryLegacy = service.createTask({
      listId,
      title: 'Legacy P5 active delivery',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        delivery: {
          phases: [{ id: 'phase-legacy', title: 'Legacy', status: 'active', childTaskIds: [] }],
          operatorNotes: []
        }
      }
    })

    const activeDeliveryCanonical = service.createTask({
      listId,
      title: 'Canonical P1 active delivery',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        delivery: {
          phases: [{ id: 'phase-canonical', title: 'Canonical', status: 'active', childTaskIds: [] }],
          operatorNotes: []
        }
      }
    })

    service.updateTask({
      id: activeDeliveryLegacy.id,
      status: 'in_progress',
      actorAgentId: lead.id
    })
    service.updateTask({
      id: activeDeliveryCanonical.id,
      status: 'in_progress',
      actorAgentId: lead.id
    })

    db.raw().exec('PRAGMA ignore_check_constraints = ON')
    db.raw().prepare('UPDATE tasks SET priority = ? WHERE id = ?').run(5, activeDeliveryLegacy.id)

    const leadWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(leadWork.ok, true)

    const activeDeliveries = leadWork.leadView!.activeDeliveries ?? []
    assert.equal(activeDeliveries.length, 2)
    assert.equal(activeDeliveries[0].id, activeDeliveryLegacy.id)
    assert.equal(activeDeliveries[1].id, activeDeliveryCanonical.id)
  } finally {
    await db.close()
  }
})

test('leadView.unrouted lists ready tasks without a live owner', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-view-4'
    service.upsertWorkspace({ id: wsId, title: 'Lead View 4', paths: ['/tmp/lead-view-4'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({
      agentId: lead.id,
      workspaceId: wsId,
      sessionId: 'lead-live'
    })

    const liveDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: liveDev.id,
      workspaceId: wsId,
      sessionId: 'dev-live'
    })

    const deadDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['dev']
    })

    const listId = `work::workspace-${wsId}`
    const unassignedReady = service.createTask({
      listId,
      title: 'Ready unassigned',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    const readyDeadOwner = service.createTask({
      listId,
      title: 'Ready owned by dead agent',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: deadDev.id
      }
    })
    const readyLiveOwner = service.createTask({
      listId,
      title: 'Ready owned by live agent',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: liveDev.id
      }
    })
    const inProgressSeed = service.createTask({
      listId,
      title: 'in_progress without assignment',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    service.updateTask({ id: inProgressSeed.id, status: 'in_progress', actorAgentId: liveDev.id, actorAgent: 'codex' })
    const inProgressUnassigned = inProgressSeed

    const leadWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(leadWork.ok, true)
    const unroutedIds = new Set(leadWork.leadView!.unrouted.map((t) => t.id))
    assert.ok(unroutedIds.has(unassignedReady.id), 'unassigned ready task is unrouted')
    assert.ok(unroutedIds.has(readyDeadOwner.id), 'ready task with dead owner is unrouted')
    assert.ok(!unroutedIds.has(readyLiveOwner.id), 'ready task with live owner is NOT unrouted')
    assert.ok(!unroutedIds.has(inProgressUnassigned.id), 'non-ready statuses are not unrouted')
  } finally {
    await db.close()
  }
})

test('leadView recognizes nested metadata.routing.assignedAgentId fallback for assignmentCount and unrouted', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lead-view-nested-fallback'
    service.upsertWorkspace({ id: wsId, title: 'Lead View Nested Fallback', paths: ['/tmp/lead-view-nested-fallback'] })

    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: wsId, sessionId: 'lead-live' })

    const liveDev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({ agentId: liveDev.id, workspaceId: wsId, sessionId: 'dev-live' })

    const listId = `work::workspace-${wsId}`
    const nestedAssignedTask = service.createTask({
      listId,
      title: 'Nested routing assigned task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        routing: {
          assignedAgentId: liveDev.id,
          assignedDisplayName: 'dev-live'
        }
      }
    })

    const leadWork = await service.workspaceMyWork(wsId, lead.id)
    assert.equal(leadWork.ok, true)

    const liveDevAgent = leadWork.leadView!.liveAgents.find((a) => a.id === liveDev.id)
    assert.ok(liveDevAgent, 'liveDev agent must be present in liveAgents')
    assert.equal(liveDevAgent!.assignmentCount, 1, 'nested routing.assignedAgentId must increment assignmentCount')

    const unroutedIds = new Set(leadWork.leadView!.unrouted.map((t) => t.id))
    assert.ok(!unroutedIds.has(nestedAssignedTask.id), 'task with live nested routing.assignedAgentId must NOT be unrouted')
  } finally {
    await db.close()
  }
})

test('applyTaskStageRouting records routing.assignmentRejected when SoD rejects explicit stage assignment', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-sod-rejection-test'
    service.upsertWorkspace({ id: wsId, title: 'SoD Rejection Test', paths: ['/tmp/sod-rejection-test'] })

    const devAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev', 'reviewer', 'qa']
    })
    const listId = `work::workspace-${wsId}`

    const task = service.createTask({
      listId,
      title: 'SoD Rejection Task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })

    service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgentId: devAgent.id
    })

    // Update task to ready_for_review while trying to explicitly assign to the implementer
    const updated = service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: devAgent.id,
      metadata: {
        assignedAgentId: devAgent.id
      }
    })

    assert.ok(updated)
    const routing = updated.metadata?.routing as any
    assert.ok(routing?.assignmentRejected, 'routing.assignmentRejected must be recorded')
    assert.equal(routing.assignmentRejected.agentId, devAgent.id)
    assert.equal(routing.assignmentRejected.reason, 'sod_violation')
    assert.equal(routing.assignmentRejected.stage, 'ready_for_review')
  } finally {
    await db.close()
  }
})
