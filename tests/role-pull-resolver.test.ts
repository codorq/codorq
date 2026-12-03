import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import type { WorkspaceMyWorkResponse, WorkspaceMyWorkUnavailableResponse } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

function expectOk(
  response: WorkspaceMyWorkResponse | WorkspaceMyWorkUnavailableResponse
): WorkspaceMyWorkResponse {
  if (!response.ok) {
    throw new Error((response as WorkspaceMyWorkUnavailableResponse).message)
  }
  return response as WorkspaceMyWorkResponse
}

async function setupTwoDevs(workspaceId: string, service: MemoryService) {
  service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  const devA = await service.registerAgentInstance({
    workspaceId,
    family: 'codex',
    roles: ['dev', 'frontend_dev'],
    sessionId: `${workspaceId}-A`
  })
  await service.startRuntimeSessionAsync({
    workspaceId,
    agentId: devA.id,
    sessionId: `${workspaceId}-A`
  })
  const devB = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev', 'frontend_dev'],
    sessionId: `${workspaceId}-B`
  })
  await service.startRuntimeSessionAsync({
    workspaceId,
    agentId: devB.id,
    sessionId: `${workspaceId}-B`
  })
  return { devA, devB }
}

test('role_pull resolver: assignedAgentId pin hides ready task from other role-eligible agents', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-assigned-pin'
    const { devA, devB } = await setupTwoDevs(workspaceId, service)

    const pinned = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Pinned to dev A',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        assignedAgentId: devA.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const workA = expectOk(await service.workspaceMyWork(workspaceId, devA.id))
    const aAssignedIds = workA.assignedToMe.map((t) => t.id)
    assert.ok(aAssignedIds.includes(pinned.id), 'dev A should see its pinned task in assignedToMe')

    const workB = expectOk(await service.workspaceMyWork(workspaceId, devB.id))
    const bIds = (workB.readyForMyRoles.dev || []).map((t) => t.id)
    assert.equal(bIds.includes(pinned.id), false, 'dev B must not see a task pinned to dev A')
  } finally {
    await db.close()
  }
})

test('role_pull resolver: a routing-only record is promoted, and the authority decides rerouting', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-routing-pin'
    const { devA, devB } = await setupTwoDevs(workspaceId, service)

    const pinned = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Routing-pinned to dev A',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        routing: { assignedAgentId: devA.id },
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const workA = expectOk(await service.workspaceMyWork(workspaceId, devA.id))
    const aAssignedIds = workA.assignedToMe.map((t) => t.id)
    assert.ok(
      aAssignedIds.includes(pinned.id),
      'dev A should see a task pinned via metadata.routing.assignedAgentId in assignedToMe'
    )

    const persisted = service['getTaskById'](pinned.id)
    assert.equal(
      persisted?.metadata?.assignedAgentId,
      devA.id,
      'routing.assignedAgentId must be canonicalized to metadata.assignedAgentId'
    )

    const workB = expectOk(await service.workspaceMyWork(workspaceId, devB.id))
    const bIds = (workB.readyForMyRoles.dev || []).map((t) => t.id)
    assert.equal(
      bIds.includes(pinned.id),
      false,
      'dev B must not see a task pinned via metadata.routing.assignedAgentId'
    )

    // Rerouting through routing alone, while the top-level field still names dev A, must not move
    // the task: metadata.assignedAgentId is the single authority and routing is a derived copy, so
    // a routing value can no longer decide the owner behind an explicit assignment (task 0e0916d4,
    // defect I). Note the spread carries the canonicalized top-level dev A into this write.
    service.updateTask({
      id: pinned.id,
      metadata: {
        ...pinned.metadata,
        routing: { assignedAgentId: devB.id }
      }
    })

    const routingOnly = service['getTaskById'](pinned.id)
    assert.equal(
      routingOnly?.metadata?.assignedAgentId,
      devA.id,
      'a routing write does not override the authoritative assignment'
    )
    assert.equal(
      (routingOnly?.metadata?.routing as Record<string, unknown> | undefined)?.assignedAgentId,
      devA.id,
      'the derived copy is corrected back to the authority rather than left disagreeing'
    )

    // Rerouting the supported way moves the task and takes the derived copy with it.
    service.updateTask({
      id: pinned.id,
      metadata: { assignedAgentId: devB.id }
    })

    const rerouted = service['getTaskById'](pinned.id)
    assert.equal(rerouted?.metadata?.assignedAgentId, devB.id, 'a top-level write reroutes')
    assert.equal(
      (rerouted?.metadata?.routing as Record<string, unknown> | undefined)?.assignedAgentId,
      devB.id,
      'routing follows the authority'
    )

    const reroutedWorkB = expectOk(await service.workspaceMyWork(workspaceId, devB.id))
    const bAssignedIds = reroutedWorkB.assignedToMe.map((t) => t.id)
    assert.ok(
      bAssignedIds.includes(pinned.id),
      'dev B should see the task in assignedToMe after the assignment moves from dev A to dev B'
    )
  } finally {
    await db.close()
  }
})

test('role_pull resolver: explicit clear releases ready_for_qa task from stale stage assignment', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-qa-clear-pin'
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
    const dev = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      sessionId: `${workspaceId}-dev`
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: dev.id,
      sessionId: `${workspaceId}-dev`
    })
    const reviewer = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId: `${workspaceId}-reviewer`
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: reviewer.id,
      sessionId: `${workspaceId}-reviewer`
    })
    const qaA = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['qa'],
      sessionId: `${workspaceId}-qa-a`
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: qaA.id,
      sessionId: `${workspaceId}-qa-a`
    })
    const qaB = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['qa'],
      sessionId: `${workspaceId}-qa-b`
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: qaB.id,
      sessionId: `${workspaceId}-qa-b`
    })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'QA pin then clear',
      status: 'ready',
      priority: 0,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        routing: {
          requiredRoles: ['dev'],
          assignedAgentId: dev.id
        },
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({
      id: task.id,
      status: 'ready_for_qa',
      actorAgentId: reviewer.id,
      metadata: {
        assignedAgentId: null,
        routing: {
          assignedAgentId: null,
          requiredRoles: ['qa'],
          reason: 'stale QA target expired; return to role lane'
        }
      }
    })

    const released = service['getTaskById'](task.id)
    assert.equal(released?.metadata?.assignedAgentId, undefined)
    assert.equal((released?.metadata?.routing as Record<string, unknown> | undefined)?.assignedAgentId, undefined)
    assert.equal((released?.metadata?.routing as Record<string, unknown> | undefined)?.preferredQaAgentId, undefined)

    const workA = expectOk(await service.workspaceMyWork(workspaceId, qaA.id))
    assert.equal(workA.assignedToMe.some((item) => item.id === task.id), false)

    const workB = expectOk(await service.workspaceMyWork(workspaceId, qaB.id))
    const qaReadyIds = (workB.readyForMyRoles.qa || []).map((item) => item.id)
    assert.ok(qaReadyIds.includes(task.id), 'cleared ready_for_qa task should be visible in another QA role lane')
  } finally {
    await db.close()
  }
})

test('role_pull resolver: assignment is released when targeted agent goes transport_dead', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-stale-release'
    const { devA, devB } = await setupTwoDevs(workspaceId, service)

    const pinned = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Pinned then released',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        assignedAgentId: devA.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const before = expectOk(await service.workspaceMyWork(workspaceId, devB.id))
    const beforeIds = (before.readyForMyRoles.dev || []).map((t) => t.id)
    assert.equal(beforeIds.includes(pinned.id), false)

    db.getAdapter().requireSqlite()
      .prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?")
      .run(devA.id)

    const after = expectOk(await service.workspaceMyWork(workspaceId, devB.id))
    const afterIds = (after.readyForMyRoles.dev || []).map((t) => t.id)
    assert.ok(
      afterIds.includes(pinned.id),
      'dev B should see the task once the targeted agent is transport_dead'
    )
  } finally {
    await db.close()
  }
})

test('role_pull resolver: pin survives temporary session loss (status still active)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-offline-not-dead'
    const { devA, devB } = await setupTwoDevs(workspaceId, service)

    const pinned = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Pinned across reconnect',
      status: 'ready',
      priority: 4,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        assignedAgentId: devA.id,
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    db.getAdapter().requireSqlite()
      .prepare('UPDATE sessions SET status = ? WHERE id = ?')
      .run('inactive', `${workspaceId}-A`)
    db.getAdapter().requireSqlite()
      .prepare("UPDATE agent_instances SET session_id = NULL WHERE id = ?")
      .run(devA.id)

    const work = expectOk(await service.workspaceMyWork(workspaceId, devB.id))
    const ids = (work.readyForMyRoles.dev || []).map((t) => t.id)
    assert.equal(
      ids.includes(pinned.id),
      false,
      'pin must survive while owner agent is merely offline (status=active)'
    )
  } finally {
    await db.close()
  }
})

test('eligibility resolver (Tier 2): task with eligibility.families hides from non-matching family', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-eligibility-family'
    const { devA: codexDev, devB: claudeDev } = await setupTwoDevs(workspaceId, service)

    const restricted = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Codex-only task',
      status: 'ready',
      priority: 3,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        eligibility: { families: ['codex'] },
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const codexWork = expectOk(await service.workspaceMyWork(workspaceId, codexDev.id))
    const codexIds = (codexWork.readyForMyRoles.dev || []).map((t) => t.id)
    assert.ok(codexIds.includes(restricted.id), 'codex agent must see codex-eligible task')

    const claudeWork = expectOk(await service.workspaceMyWork(workspaceId, claudeDev.id))
    const claudeIds = (claudeWork.readyForMyRoles.dev || []).map((t) => t.id)
    assert.equal(claudeIds.includes(restricted.id), false, 'claude agent must not see codex-only task')
  } finally {
    await db.close()
  }
})

test('eligibility resolver (Tier 2): lead agent sees task regardless of eligibility', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-eligibility-lead-bypass'
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
    const lead = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: `${workspaceId}-lead`
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId: `${workspaceId}-lead` })

    const restricted = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Codex-only but lead can see',
      status: 'ready',
      priority: 3,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        eligibility: { families: ['codex'] },
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const work = expectOk(await service.workspaceMyWork(workspaceId, lead.id))
    const ids = (work.readyForMyRoles.dev || []).map((t) => t.id)
    assert.ok(ids.includes(restricted.id), 'lead must bypass eligibility filter and see all tasks')
  } finally {
    await db.close()
  }
})

test('eligibility resolver (Tier 2): multi-family allowlist works correctly', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-eligibility-multi'
    const { devA: codexDev, devB: claudeDev } = await setupTwoDevs(workspaceId, service)

    const shared = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Codex or Claude task',
      status: 'ready',
      priority: 3,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        eligibility: { families: ['codex', 'claude'] },
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const codexWork = expectOk(await service.workspaceMyWork(workspaceId, codexDev.id))
    const claudeWork = expectOk(await service.workspaceMyWork(workspaceId, claudeDev.id))
    assert.ok((codexWork.readyForMyRoles.dev || []).map((t) => t.id).includes(shared.id), 'codex sees shared task')
    assert.ok((claudeWork.readyForMyRoles.dev || []).map((t) => t.id).includes(shared.id), 'claude sees shared task')
  } finally {
    await db.close()
  }
})

test('role_pull resolver: idle dev ignores non-executable summary and held ready rows', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    const workspaceId = 'ws-idle-dev-non-executable'
    service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
    const dev = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { nonTerminal: true },
      sessionId: `${workspaceId}-dev`
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: dev.id, sessionId: `${workspaceId}-dev` })

    const summary = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Parked dispatcher summary',
      status: 'ready',
      priority: 0,
      metadata: {
        workspaceId,
        isSummaryTask: true,
        summaryTask: true,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Lead splits this into executable child tasks.'],
        testPlan: ['Lead verifies child task creation.']
      }
    })
    const checkpoint = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Lead backlog checkpoint',
      status: 'ready',
      priority: 0,
      metadata: {
        workspaceId,
        kind: 'ready_backlog_checkpoint',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Lead replenishes ready backlog.'],
        testPlan: ['Lead confirms next executable task.']
      }
    })
    const held = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Held parked row',
      status: 'ready',
      priority: 0,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        backlogDecision: { outcome: 'held', reasonCode: 'parked' },
        acceptanceCriteria: ['Wait for lead promotion.'],
        testPlan: ['Lead promotes when active sprint capacity opens.']
      }
    })

    const work = expectOk(await service.workspaceMyWork(workspaceId, dev.id))
    const readyIds = new Set((work.readyForMyRoles.dev || []).map((task) => task.id))
    assert.equal(work.assignedToMe.length, 0)
    assert.equal(readyIds.has(summary.id), false)
    assert.equal(readyIds.has(checkpoint.id), false)
    assert.equal(readyIds.has(held.id), false)

    const report = await service.workspaceIdleReport(workspaceId)
    assert.equal(report.suggestedPairings.some((pairing) => pairing.agentId === dev.id), false)
    assert.equal(report.leadAction?.stalled, true)
    assert.match(report.leadAction?.reasons.join(' ') || '', /executable backlog depleted/)
  } finally {
    await db.close()
  }
})
