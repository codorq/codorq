import { withTaskActivityHeartbeat } from '../src/core/task-execution-tracking.js'
import { computeDeliveryHealthSnapshot } from '../src/core/delivery-health.js'
import { readTaskActivityAt } from '../src/core/task-activity-clock.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('computeDeliveryHealthSnapshot correctly computes snapshot and leadView includes active deliveries', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: true,
    namespace: 'work',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })
  
  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    
    const lead = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['lead'],
      sessionId: 'sess1',
      claimLeadIfMissing: true
    })
    service.startRuntimeSession({ workspaceId: 'ws1', agentId: lead.id, sessionId: 'sess1' })
    await service.setWorkspaceLeadAsync({
      workspaceId: 'ws1',
      agentId: lead.id,
      actorAgentId: lead.id,
      trigger: 'manual',
      operatorOverride: true
    })
    
    // Create children
    const child1 = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Child 1',
      status: 'ready',
      metadata: { workspaceId: 'ws1', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('done', child1.id)

    const child2 = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Child 2',
      status: 'ready',
      metadata: { workspaceId: 'ws1', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('in_progress', child2.id)

    const child3 = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Child 3',
      status: 'ready',
      metadata: { workspaceId: 'ws1', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    
    // child3 blocked by child2
    service.addTaskDependency({
      taskId: child3.id,
      dependsOnTaskId: child2.id,
      actorAgentId: lead.id
    })
    
    // Create delivery task
    const delivery = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'My Delivery',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({
      id: delivery.id,
      status: 'in_progress',
      metadata: {
        assignedAgentId: lead.id,
        delivery: {
          phases: [
            {
              id: 'p1',
              title: 'Phase 1',
              status: 'active',
              childTaskIds: [child1.id, child2.id, child3.id]
            }
          ]
        }
      },
      actorAgentId: lead.id
    })
    
    const myWork = await service.workspaceMyWork('ws1', lead.id)
    const leadView = (myWork as any).leadView
    assert.ok(leadView)
    assert.ok(leadView.activeDeliveries)
    assert.equal(leadView.activeDeliveries.length, 1)
    
    const activeDelivery = leadView.activeDeliveries[0]
    assert.equal(activeDelivery.id, delivery.id)
    assert.equal(activeDelivery.activePhase, 'Phase 1')
    
    const snap = activeDelivery.healthSnapshot
    assert.ok(snap)
    assert.equal(snap.childrenTotal, 3)
    assert.equal(snap.childrenDone, 1)
    assert.equal(snap.childrenBlocked, 1)
    assert.equal(snap.momentum, 'blocked')
    
    assert.deepEqual(snap.criticalPath, [child2.id, child3.id])
    assert.deepEqual(snap.parallelizableNow, []) // child3 is blocked
    
  } finally {
    await service.close()
    await db.close()
  }
})

test('delivery write normalisation: invalid phase status coerced to pending, healthSnapshot stripped from writes', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: true,
    namespace: 'work',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })

  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws2', title: 'WS2', paths: ['/tmp/ws2'] })

    const agent = await service.registerAgentInstance({
      workspaceId: 'ws2',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess2'
    })

    const task = service.createTask({
      listId: 'work::workspace-ws2',
      title: 'Delivery normalisation',
      status: 'ready',
      metadata: { workspaceId: 'ws2', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    service.updateTask({
      id: task.id,
      metadata: {
        delivery: {
          phases: [
            { id: 'p1', title: 'Valid', status: 'active' },
            { id: 'p2', title: 'Invalid', status: 'bogus' },
            { id: 'p3', title: 'Missing' }
          ],
          healthSnapshot: { childrenTotal: 99, momentum: 'moving' }
        }
      },
      actorAgentId: agent.id
    })

    const row = db.raw().prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(task.id) as { metadata_json: string }
    const stored = JSON.parse(row.metadata_json)
    const delivery = stored.delivery

    assert.ok(delivery)
    assert.equal(delivery.phases.find((p: any) => p.id === 'p1').status, 'active')
    assert.equal(delivery.phases.find((p: any) => p.id === 'p2').status, 'pending')
    assert.equal(delivery.phases.find((p: any) => p.id === 'p3').status, 'pending')
    assert.equal(delivery.healthSnapshot, undefined)

    // phase merge by id keeps normalising on subsequent writes
    service.updateTask({
      id: task.id,
      metadata: { delivery: { phases: [{ id: 'p2', title: 'Invalid again', status: 'nonsense' }] } },
      actorAgentId: agent.id
    })
    const row2 = db.raw().prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(task.id) as { metadata_json: string }
    const delivery2 = JSON.parse(row2.metadata_json).delivery
    assert.equal(delivery2.phases.find((p: any) => p.id === 'p2').status, 'pending')
    assert.equal(delivery2.phases.length, 3)
  } finally {
    await service.close()
    await db.close()
  }
})

test('activeDeliveries flags stalled momentum and reports agent availability per role', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: true,
    namespace: 'work',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })

  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws3', title: 'WS3', paths: ['/tmp/ws3'] })

    const lead = await service.registerAgentInstance({
      workspaceId: 'ws3',
      family: 'claude',
      roles: ['lead'],
      sessionId: 'sess3-lead',
      claimLeadIfMissing: true
    })
    service.startRuntimeSession({ workspaceId: 'ws3', agentId: lead.id, sessionId: 'sess3-lead' })
    await service.setWorkspaceLeadAsync({
      workspaceId: 'ws3',
      agentId: lead.id,
      actorAgentId: lead.id,
      trigger: 'manual',
      operatorOverride: true
    })
    const idleDev = await service.registerAgentInstance({
      workspaceId: 'ws3',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess3-dev'
    })
    service.startRuntimeSession({ workspaceId: 'ws3', agentId: idleDev.id, sessionId: 'sess3-dev' })

    const child = service.createTask({
      listId: 'work::workspace-ws3',
      title: 'Stalled child',
      status: 'ready',
      metadata: { workspaceId: 'ws3', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const summary = service.createTask({
      listId: 'work::workspace-ws3',
      title: 'Stalled delivery',
      status: 'ready',
      metadata: { workspaceId: 'ws3', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({
      id: summary.id,
      metadata: {
        delivery: {
          phases: [{ id: 'p1', title: 'Phase 1', status: 'active', childTaskIds: [child.id] }]
        }
      },
      actorAgentId: lead.id
    })

    // No blocked children + last activity older than 4h => stalled
    const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE tasks SET updated_at = ? WHERE id IN (?, ?)').run(fiveHoursAgo, child.id, summary.id)

    const myWork = await service.workspaceMyWork('ws3', lead.id)
    const leadView = (myWork as any).leadView
    assert.ok(leadView?.activeDeliveries?.length)

    const entry = leadView.activeDeliveries.find((d: any) => d.id === summary.id)
    assert.ok(entry)
    assert.equal(entry.healthSnapshot.momentum, 'stalled')
    assert.equal(entry.stalled, true)
    const after = await service.getTaskByIdAsync(child.id)
    assert.ok(after)
    assert.ok(after.updatedAt > fiveHoursAgo, 'scheduler still advances its CAS row version')
    assert.equal(readTaskActivityAt(after), fiveHoursAgo, 'routing diagnostics are not work progress')
    const events = await service.listTaskEventsForTaskAsync(child.id)
    assert.ok(events.some(event => (event.payload?.scheduler as any)?.reason?.startsWith('dispatch_no_eligible_agent_')))

    await service.updateTaskAsync({ id: child.id, description: 'Concrete work update', actorAgentId: lead.id })
    const moving = await service.workspaceMyWork('ws3', lead.id)
    const refreshed = (moving as any).leadView.activeDeliveries.find((delivery: any) => delivery.id === summary.id)
    assert.equal(refreshed.healthSnapshot.momentum, 'moving', 'genuine actor progress restores momentum')


    assert.ok(entry.agentAvailability)
    assert.equal(entry.agentAvailability.dev.idle, 1)
    assert.equal(entry.agentAvailability.lead.idle + entry.agentAvailability.lead.active, 1)
  } finally {
    await service.close()
    await db.close()
  }
})

test('fixed-clock delivery health ignores valid bookkeeping versions and preserves progress and blocker boundaries', () => {
  const now = Date.parse('2026-11-05T12:00:00.000Z')
  const stale = new Date(now - 5 * 60 * 60 * 1000).toISOString()
  const fresh = new Date(now).toISOString()
  const child: any = { id: 'child', status: 'ready', updatedAt: fresh, blockedBy: [],
    metadata: { schedulerActivity: { rowVersion: fresh, lastActivityAt: stale } } }
  const summary: any = { id: 'summary', status: 'ready', updatedAt: stale,
    metadata: { delivery: { phases: [{ childTaskIds: ['child'] }] } } }
  const graph: any = { tasks: [summary, child], dependencies: [] }
  const before = structuredClone(graph)
  assert.equal(computeDeliveryHealthSnapshot(summary, graph, { now })?.momentum, 'stalled')
  assert.equal(computeDeliveryHealthSnapshot(summary, graph, { now })?.lastActivityAt, stale)
  assert.deepEqual(graph, before, 'health calculation is read only')
  const heartbeat = withTaskActivityHeartbeat(child.metadata, { actorAgentId: 'dev' }, fresh)
  assert.equal(heartbeat.schedulerActivity, undefined, 'actual task-linked evidence clears same-clock bookkeeping')
  assert.equal(child.metadata.schedulerActivity.lastActivityAt, stale, 'evidence does not mutate the observed snapshot')

  child.updatedAt = new Date(now + 1).toISOString()
  assert.equal(computeDeliveryHealthSnapshot(summary, graph, { now })?.momentum, 'moving', 'actor version invalidates old marker')
  child.status = 'blocked'
  assert.equal(computeDeliveryHealthSnapshot(summary, graph, { now })?.momentum, 'blocked', 'blocker wins over fresh activity')
  child.status = 'done'
  child.updatedAt = fresh
  assert.equal(computeDeliveryHealthSnapshot(summary, graph, { now })?.momentum, 'moving', 'completed children are not stalled')
  assert.equal(readTaskActivityAt({ updatedAt: fresh, metadata: { schedulerActivity: { rowVersion: fresh, lastActivityAt: 'invalid' } } }), fresh)
  assert.equal(readTaskActivityAt({ updatedAt: fresh, metadata: { schedulerActivity: { rowVersion: fresh, lastActivityAt: new Date(now + 1).toISOString() } } }), fresh)
})

for (const mode of ['sync', 'async'] as const) {
  test(`same-clock ${mode} actor update invalidates scheduler activity bookkeeping`, async ctx => {
    const now = Date.parse('2026-11-05T12:00:00.000Z')
    ctx.mock.timers.enable({ apis: ['Date'], now })
    const db = await createTestMemoryDb()
    const service = new MemoryService(db, {
      redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: { enabled: false } as any
    })
    try {
      service.upsertWorkspace({ id: 'clock', title: 'Clock', paths: ['/tmp/clock'] })
      const task = service.createTask({ listId: 'work::workspace-clock', title: 'Clock fixture', status: 'draft',
        metadata: { workspaceId: 'clock', requiredRoles: ['dev'] } })
      const stale = new Date(now - 5 * 60 * 60 * 1000).toISOString()
      const metadata = { ...task.metadata, schedulerActivity: { rowVersion: task.updatedAt, lastActivityAt: stale } }
      db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), task.id)
      const before = await service.getTaskByIdAsync(task.id)
      assert.ok(before)
      assert.equal(readTaskActivityAt(before), stale)
      const update = { id: task.id, description: 'Actual work at the same clock tick' }
      if (mode === 'sync') service.updateTask(update)
      else await service.updateTaskAsync(update)
      const after = await service.getTaskByIdAsync(task.id)
      assert.ok(after)
      assert.equal(after.updatedAt, before.updatedAt, 'fixture holds the exact equal-millisecond boundary')
      assert.equal(after.metadata?.schedulerActivity, undefined)
      assert.equal(readTaskActivityAt(after), new Date(now).toISOString())
    } finally {
      await service.close()
      await db.close()
    }
  })
}
