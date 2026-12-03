import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import type { WorkspaceMyWorkTaskItem } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function createTestService(extraOptions: Record<string, unknown> = {}) {
  const memoryDb = await createTestMemoryDb()
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    ...extraOptions
  } as any)
  return { memoryDb, service }
}

const workspaceId = 'ws-sod'
const listId = `work::workspace-${workspaceId}`

function setupWorkspace(memoryDb: any, leadId: string) {
  const now = new Date().toISOString()
  memoryDb.raw().prepare(`
    INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(workspaceId, 'SoD Workspace', 'work', leadId, 'locked', now, now)
}

function registerAgent(memoryDb: any, id: string, roles: string[]) {
  const now = new Date().toISOString()
  memoryDb.raw().prepare(`
    INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, workspaceId, 'codex', id, JSON.stringify(roles), 'active', now, now)
}

function bindRuntimeSession(memoryDb: any, sessionId: string, agentId: string, primaryPaneId: string) {
  const now = new Date().toISOString()
  memoryDb.raw().prepare(`
    INSERT INTO sessions (
      id, agent, agent_id, workspace_id, host_id, status, started_at, last_heartbeat_at,
      title, created_at, updated_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sessionId,
    'codex',
    agentId,
    workspaceId,
    'test-host',
    'active',
    now,
    now,
    agentId,
    now,
    now,
    JSON.stringify({
      namespace: 'work',
      runtimeSession: true,
      workspaceId,
      agentId,
      primaryPaneId
    })
  )
  memoryDb.raw().prepare(`
    UPDATE agent_instances
    SET session_id = ?, updated_at = ?
    WHERE id = ?
  `).run(sessionId, now, agentId)
}

test('ready_for_qa stage routing does not pin QA back to the implementer', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead'
    const devId = 'agent-dev'
    const reviewerId = 'agent-reviewer'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead'])
    registerAgent(memoryDb, devId, ['dev', 'qa'])
    registerAgent(memoryDb, reviewerId, ['reviewer', 'qa'])

    const taskId = 'task-stale-qa-pin'
    // lastQaAgentId simulates a stale QA-history pin pointing at the implementer,
    // the 052eb42b failure mode that trapped ready_for_qa on the implementer/lead.
    service.createTask({
      id: taskId,
      listId,
      title: 'Stale QA pin task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        lastQaAgentId: devId,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })

    const task = await service.getTaskByIdAsync(taskId)
    assert.ok(task)
    const metadata = task!.metadata || {}
    const routing = (metadata.routing || {}) as Record<string, unknown>
    assert.equal(metadata.assignedAgentId, undefined, 'flat assignedAgentId must not pin the implementer for QA')
    assert.equal(routing.assignedAgentId, undefined, 'routing.assignedAgentId must not pin the implementer for QA')
    assert.equal(routing.preferredQaAgentId, undefined, 'preferredQaAgentId must not resurrect the implementer pin')
    assert.equal(routing.implementationAssignedAgentId, devId, 'implementer attribution must be preserved')
  } finally {
    await memoryDb.close()
  }
})

test('explicit QA routing to the implementer is neutralized into role-pull', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead'
    const devId = 'agent-dev'
    const reviewerId = 'agent-reviewer'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead'])
    registerAgent(memoryDb, devId, ['dev', 'qa'])
    registerAgent(memoryDb, reviewerId, ['reviewer', 'qa'])

    const taskId = 'task-explicit-qa-pin'
    service.createTask({
      id: taskId,
      listId,
      title: 'Explicit QA pin task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({
      id: taskId,
      status: 'ready_for_qa',
      actorAgentId: reviewerId,
      metadata: { assignedAgentId: devId }
    })

    const task = await service.getTaskByIdAsync(taskId)
    assert.ok(task)
    const metadata = task!.metadata || {}
    const routing = (metadata.routing || {}) as Record<string, unknown>
    assert.equal(metadata.assignedAgentId, undefined, 'explicit assignment equal to the implementer must be neutralized')
    assert.equal(routing.assignedAgentId, undefined)
  } finally {
    await memoryDb.close()
  }
})

test('explicit review routing to the implementer is neutralized into role-pull', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead'
    const devId = 'agent-dev'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead'])
    registerAgent(memoryDb, devId, ['dev', 'reviewer'])

    const taskId = 'task-explicit-review-pin'
    service.createTask({
      id: taskId,
      listId,
      title: 'Explicit review pin task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({
      id: taskId,
      status: 'ready_for_review',
      actorAgentId: devId,
      metadata: { assignedAgentId: devId }
    })

    const task = await service.getTaskByIdAsync(taskId)
    assert.ok(task)
    const metadata = task!.metadata || {}
    const routing = (metadata.routing || {}) as Record<string, unknown>
    assert.equal(metadata.assignedAgentId, undefined, 'explicit assignment equal to the implementer must be neutralized')
    assert.equal(routing.assignedAgentId, undefined)
    assert.equal(routing.implementationAssignedAgentId, devId)
  } finally {
    await memoryDb.close()
  }
})

test('explicit QA routing to the reviewer is neutralized into role-pull', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead'
    const devId = 'agent-dev'
    const reviewerId = 'agent-reviewer'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead'])
    registerAgent(memoryDb, devId, ['dev'])
    registerAgent(memoryDb, reviewerId, ['reviewer', 'qa'])

    const taskId = 'task-explicit-reviewer-qa-pin'
    service.createTask({
      id: taskId,
      listId,
      title: 'Explicit reviewer QA pin task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({
      id: taskId,
      status: 'ready_for_qa',
      actorAgentId: reviewerId,
      metadata: { assignedAgentId: reviewerId }
    })

    const task = await service.getTaskByIdAsync(taskId)
    assert.ok(task)
    const metadata = task!.metadata || {}
    const routing = (metadata.routing || {}) as Record<string, unknown>
    assert.equal(metadata.assignedAgentId, undefined, 'explicit assignment equal to the reviewer must be neutralized')
    assert.equal(routing.assignedAgentId, undefined)
    assert.equal(metadata.lastReviewerAgentId, reviewerId)
  } finally {
    await memoryDb.close()
  }
})

test('same-family distinct QA agent remains eligible after same-family review', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead'
    setupWorkspace(memoryDb, leadId)
    const dev = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['reviewer'] })
    const qa = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['qa'] })
    const devId = dev.id
    const reviewerId = reviewer.id
    const qaId = qa.id
    await service.startRuntimeSessionAsync({ workspaceId, agentId: reviewerId, sessionId: 'sess-same-family-reviewer' })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: qaId, sessionId: 'sess-same-family-qa' })

    const taskId = 'task-same-family-distinct-qa'
    service.createTask({
      id: taskId,
      listId,
      title: 'Same family distinct QA task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({
      id: taskId,
      status: 'ready_for_qa',
      actorAgentId: reviewerId,
      metadata: { assignedAgentId: qaId, requiredRoles: ['qa'] }
    })

    const reviewerWork = await service.workspaceMyWork(workspaceId, reviewerId, 5, { includeRecentResults: false })
    assert.equal(reviewerWork.ok, true)
    assert.equal(
      reviewerWork.ok && (reviewerWork.readyForMyRoles.qa || []).some((task) => task.id === taskId),
      false,
      'the reviewing agent must not see the QA gate'
    )

    const qaWork = await service.workspaceMyWork(workspaceId, qaId, 5, { includeRecentResults: false })
    assert.equal(qaWork.ok, true)
    assert.equal(
      qaWork.ok && qaWork.assignedToMe.some((task) => task.id === taskId),
      true,
      'a distinct QA agent from the same family must see the direct QA assignment'
    )
  } finally {
    await memoryDb.close()
  }
})

test('metadata-only reroute during active QA preserves the actual QA claim through tested', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead'
    const devId = 'agent-dev'
    const reviewerId = 'agent-reviewer'
    const qaId = 'agent-qa'
    const rerouteQaId = 'agent-reroute-qa'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead', 'reviewer', 'qa'])
    registerAgent(memoryDb, devId, ['dev'])
    registerAgent(memoryDb, reviewerId, ['reviewer'])
    registerAgent(memoryDb, qaId, ['qa'])
    registerAgent(memoryDb, rerouteQaId, ['qa'])
    bindRuntimeSession(memoryDb, 'sess-dev-reroute', devId, '%dev')

    const taskId = 'task-active-qa-reroute'
    service.createTask({
      id: taskId,
      listId,
      title: 'Active QA reroute metadata drift task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'git',
        evidence: { commit: 'a'.repeat(40), branch: 'feat/qa-routing' }
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })

    const claimed = await service.getTaskByIdAsync(taskId)
    const claimedMetadata = claimed?.metadata || {}
    const claimedRouting = (claimedMetadata.routing || {}) as Record<string, unknown>
    assert.equal(claimedMetadata.qaAssignedAgentId, qaId, 'QA claim must refresh top-level QA assignment agent')
    assert.equal(claimedMetadata.qaAssignedDisplayName, claimedMetadata.lastQaDisplayName, 'QA claim must refresh top-level QA assignment display name')
    assert.equal(claimedRouting.qaAssignedAgentId, qaId, 'QA claim must refresh routing QA assignment agent')
    assert.equal(claimedRouting.qaAssignedDisplayName, claimedMetadata.lastQaDisplayName, 'QA claim must refresh routing QA assignment display name')

    assert.throws(() => {
      service.updateTask({
        id: taskId,
        status: 'qa_in_progress',
        actorAgentId: leadId,
        metadata: {
          assignedAgentId: rerouteQaId,
          qaAssignedAgentId: rerouteQaId,
          qaAssignedDisplayName: 'wrong-reroute-top-level',
          lastQaAgentId: leadId,
          lastQaDisplayName: 'wrong-lead',
          routing: {
            assignedAgentId: rerouteQaId,
            qaAssignedAgentId: rerouteQaId,
            qaAssignedDisplayName: 'wrong-reroute',
            assignedReason: 'metadata-only reroute during active QA'
          }
        }
      })
    }, /claim rejected: current status is qa_in_progress/)

    service.updateTask({
      id: taskId,
      status: 'qa_in_progress',
      actorAgentId: qaId,
      metadata: {
        assignedAgentId: rerouteQaId,
        qaAssignedAgentId: rerouteQaId,
        qaAssignedDisplayName: 'wrong-reroute-top-level',
        lastQaAgentId: rerouteQaId,
        lastQaDisplayName: 'wrong-reroute',
        routing: {
          assignedAgentId: rerouteQaId,
          qaAssignedAgentId: rerouteQaId,
          qaAssignedDisplayName: 'wrong-reroute',
          assignedReason: 'stale metadata during active QA'
        }
      }
    })

    const duringQa = await service.getTaskByIdAsync(taskId)
    const duringMetadata = duringQa?.metadata || {}
    const duringRouting = (duringMetadata.routing || {}) as Record<string, unknown>
    assert.equal(duringMetadata.assignedAgentId, qaId, 'active QA assignee must remain the claiming QA actor')
    assert.equal(duringMetadata.lastQaAgentId, qaId, 'lead metadata update must not become last QA actor')
    assert.equal(duringMetadata.qaAssignedAgentId, qaId, 'top-level QA assignment agent must remain the claiming QA actor')
    assert.equal(duringMetadata.qaAssignedDisplayName, duringMetadata.lastQaDisplayName, 'top-level QA display name must remain the claiming QA actor')
    assert.notEqual(duringMetadata.lastQaDisplayName, 'wrong-lead')
    assert.notEqual(duringMetadata.lastQaDisplayName, 'wrong-reroute')
    assert.notEqual(duringMetadata.qaAssignedDisplayName, 'wrong-reroute-top-level')
    assert.equal(duringRouting.assignedAgentId, qaId)
    assert.equal(duringRouting.qaAssignedAgentId, qaId)
    assert.equal(duringRouting.qaAssignedDisplayName, duringMetadata.lastQaDisplayName)
    assert.notEqual(duringRouting.assignedAgentId, rerouteQaId)

    service.addQaResult({
      workspaceId,
      taskId,
      agentId: qaId,
      outcome: 'pass',
      executedChecks: ['active QA metadata drift regression'],
      candidateCommit: 'a'.repeat(40)
    })
    service.updateTask({ id: taskId, status: 'tested', actorAgentId: qaId })

    const tested = await service.getTaskByIdAsync(taskId)
    const testedMetadata = tested?.metadata || {}
    const testedRouting = (testedMetadata.routing || {}) as Record<string, unknown>
    assert.equal(tested?.status, 'tested')
    assert.equal(testedMetadata.assignedAgentId, devId, 'tested work routes back to the implementer for integration')
    assert.equal(testedMetadata.lastQaAgentId, qaId, 'tested task metadata must match the recorded QA result actor')
    assert.equal(testedMetadata.qaAssignedAgentId, qaId, 'tested top-level QA assignment must match the recorded QA result actor')
    assert.equal(testedMetadata.qaAssignedDisplayName, testedMetadata.lastQaDisplayName, 'tested top-level QA display must match the recorded QA result actor')
    assert.equal(testedRouting.qaAssignedAgentId, qaId, 'routing QA field must preserve the actual QA actor')
    assert.equal(testedRouting.qaAssignedDisplayName, testedMetadata.lastQaDisplayName, 'routing QA display must preserve the actual QA actor')
    assert.equal(testedRouting.assignedAgentId, devId, 'tested tasks hand the active assignment to the integration owner, not QA')
  } finally {
    await memoryDb.close()
  }
})

test('QA writes reject a genuinely stale actor whose own runtime session is occupied by a successor', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-stale-lead'
    const devId = 'agent-dev-identity'
    const reviewerId = 'agent-reviewer-identity'
    const qaId = 'agent-qa-identity'
    const successorId = 'agent-lead-successor'
    const qaSessionId = 'sess-current-qa'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead', 'qa'])
    registerAgent(memoryDb, devId, ['dev'])
    registerAgent(memoryDb, reviewerId, ['reviewer'])
    registerAgent(memoryDb, qaId, ['qa'])
    registerAgent(memoryDb, successorId, ['lead', 'qa'])
    bindRuntimeSession(memoryDb, qaSessionId, qaId, '%qa')
    bindRuntimeSession(memoryDb, 'sess-stale-lead', leadId, '%lead')
    // Supersede: the session's occupant pointer now names the successor while the stale
    // lead's agent row still points at the session — the c6398b31 stale-identity shape.
    memoryDb.raw().prepare("UPDATE sessions SET agent_id = ? WHERE id = ?").run(successorId, 'sess-stale-lead')

    const taskId = 'task-qa-identity-conflict'
    service.createTask({
      id: taskId,
      listId,
      title: 'QA identity conflict task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: taskId, actorAgentId: successorId, metadata: { completionPolicy: 'non_git' } })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })

    const guardedService = service.withMcpSession('mcp-transport-qa', undefined, qaSessionId)

    assert.throws(() => {
      guardedService.addQaResult({
        workspaceId,
        taskId,
        agentId: leadId,
        outcome: 'pass',
        executedChecks: ['stale lead should not be able to pass QA']
      })
    }, /qa_result_add .* identity_conflict/)
    assert.equal(service.listQaResults(workspaceId, { taskId }).length, 0, 'failed QA write must leave qa_results unchanged')

    const qaPass = guardedService.addQaResult({
      workspaceId,
      taskId,
      agentId: qaId,
      outcome: 'pass',
      executedChecks: ['current QA session occupant can pass QA']
    })
    const nonGitResultRef = { kind: 'qa_result', id: qaPass.id }

    assert.throws(() => {
      guardedService.updateTask({ id: taskId, status: 'done', actorAgentId: leadId, metadata: { nonGitResultRef } })
    }, /task_update .* identity_conflict/)
    assert.equal(service['getTaskById'](taskId)?.status, 'qa_in_progress', 'failed done transition must leave task state unchanged')

    guardedService.updateTask({ id: taskId, status: 'done', actorAgentId: qaId, metadata: { nonGitResultRef } })

    const task = await service.getTaskByIdAsync(taskId)
    const qaResults = service.listQaResults(workspaceId, { taskId })
    assert.equal(task?.status, 'done')
    assert.equal(qaResults.length, 1)
    assert.equal(qaResults[0]?.agentId, qaId)
  } finally {
    await memoryDb.close()
  }
})

test('designated session occupant can write despite stale ghost instances sharing the session', async () => {
  // Regression for c6398b31: dead agent rows accumulate on one runtime session (resume/reclaim
  // churn) and never expire while the live heartbeat keeps the shared session fresh. The write
  // guard must trust runtime_sessions.agentId (the single designated occupant) and NOT block the
  // occupant merely because stale status='active' siblings share its session.
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead-ghost'
    const devId = 'agent-dev-ghost'
    const reviewerId = 'agent-reviewer-ghost'
    const qaId = 'agent-qa-ghost'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead'])
    registerAgent(memoryDb, devId, ['dev'])
    registerAgent(memoryDb, reviewerId, ['reviewer'])
    registerAgent(memoryDb, qaId, ['qa'])

    const qaSessionId = 'sess-qa-ghost'
    bindRuntimeSession(memoryDb, qaSessionId, qaId, '%qaghost')
    // Stamp three dead ghosts onto the SAME runtime session (the accumulation defect).
    for (const ghostId of ['ghost-a', 'ghost-b', 'ghost-c']) {
      registerAgent(memoryDb, ghostId, ['qa'])
      memoryDb.raw().prepare("UPDATE agent_instances SET session_id = ? WHERE id = ?").run(qaSessionId, ghostId)
    }
    // Sanity: the session now has 4 active rows, only qaId is the designated occupant.
    assert.equal(service.listActiveAgentInstancesBySession(workspaceId, qaSessionId).length, 4)

    const taskId = 'task-ghost-occupancy'
    service.createTask({
      id: taskId,
      listId,
      title: 'Ghost occupancy task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: taskId, actorAgentId: leadId, metadata: { completionPolicy: 'non_git' } })
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })

    const guardedService = service.withMcpSession('mcp-transport-ghost', undefined, qaSessionId)
    // The genuine occupant must write despite the ghosts sharing its session.
    const qaPass = guardedService.addQaResult({
      workspaceId,
      taskId,
      agentId: qaId,
      outcome: 'pass',
      executedChecks: ['occupant writes despite ghost siblings']
    })
    guardedService.updateTask({ id: taskId, status: 'done', actorAgentId: qaId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    assert.equal(service['getTaskById'](taskId)?.status, 'done')
    assert.equal(service.listQaResults(workspaceId, { taskId }).length, 1)
  } finally {
    await memoryDb.close()
  }
})

test('qa_result_add succeeds for a live actor while a peer agent occupies the transport-bound session (717fe90d)', async () => {
  // Regression for 717fe90d: the lead's MCP transport was bound to a PEER agent's runtime
  // session (multi-agent workspaces share one MCP server; an unbound transport binds from
  // any tool-arg agentId), and the guard refused the lead's qa_result_add because the
  // transport session's occupant was the peer. The occupancy check must be scoped to the
  // ACTOR's own runtime session: a live actor occupying its own session may write no matter
  // whose session the transport happens to be bound to.
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-live-lead'
    const devId = 'agent-dev-peerbind'
    const reviewerId = 'agent-reviewer-peerbind'
    const peerId = 'agent-peer-epsilon'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead', 'qa'])
    registerAgent(memoryDb, devId, ['dev'])
    registerAgent(memoryDb, reviewerId, ['reviewer'])
    registerAgent(memoryDb, peerId, ['dev'])
    bindRuntimeSession(memoryDb, 'sess-lead-own', leadId, '%lead')
    bindRuntimeSession(memoryDb, 'sess-peer-epsilon', peerId, '%peer')

    const taskId = 'task-peer-bound-transport'
    service.createTask({
      id: taskId,
      listId,
      title: 'Peer-bound transport task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: taskId, actorAgentId: leadId, metadata: { completionPolicy: 'non_git' } })
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: leadId })

    // The incident shape: the writing actor's transport is bound to the PEER's session.
    const guardedService = service.withMcpSession('mcp-transport-misbound', undefined, 'sess-peer-epsilon')

    const qaPass = guardedService.addQaResult({
      workspaceId,
      taskId,
      agentId: leadId,
      outcome: 'pass',
      executedChecks: ['live peer records qa_result through a transport bound to another agent session']
    })
    guardedService.updateTask({ id: taskId, status: 'done', actorAgentId: leadId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const qaResults = service.listQaResults(workspaceId, { taskId })
    assert.equal(service['getTaskById'](taskId)?.status, 'done')
    assert.equal(qaResults.length, 1)
    assert.equal(qaResults[0]?.agentId, leadId)
  } finally {
    await memoryDb.close()
  }
})

test('lead who implemented a task cannot self-QA it through qa_in_progress or tested', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead'
    const reviewerId = 'agent-reviewer'
    const qaId = 'agent-qa'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead', 'dev', 'qa'])
    registerAgent(memoryDb, reviewerId, ['reviewer'])
    registerAgent(memoryDb, qaId, ['qa'])

    const taskId = 'task-lead-self-qa'
    service.createTask({
      id: taskId,
      listId,
      title: 'Lead self-QA task',
      status: 'ready',
      actorAgentId: leadId,
      metadata: {
        workspaceId,
        assignedAgentId: leadId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'git',
        evidence: { commit: 'a'.repeat(40), branch: 'feat/lead-self-qa' }
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })

    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: leadId })
    }, /cannot perform QA on their own implementation/)

    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })
    service.addQaResult({ workspaceId, taskId, agentId: qaId, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })

    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'tested', actorAgentId: leadId })
    }, /cannot perform QA on their own implementation/)

    // A distinct QA agent passes the same task without friction.
    service.updateTask({ id: taskId, status: 'tested', actorAgentId: qaId })
    const task = await service.getTaskByIdAsync(taskId)
    assert.equal(task?.status, 'tested')
  } finally {
    await memoryDb.close()
  }
})

test('single active multi-role agent can complete a solo task with recorded SoD relaxation', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const soloId = 'agent-solo'
    setupWorkspace(memoryDb, soloId)
    registerAgent(memoryDb, soloId, ['lead', 'dev', 'reviewer', 'qa'])

    const taskId = 'task-single-agent-solo'
    service.createTask({
      id: taskId,
      listId,
      title: 'Single-agent solo task',
      status: 'ready',
      actorAgentId: soloId,
      metadata: {
        workspaceId,
        assignedAgentId: soloId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'non_git'
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: soloId })
    const bootstrap = await service.workspaceBootstrap(workspaceId, soloId, { lite: true })
    const activeTask = bootstrap?.tasks?.assignedToMe.find((entry) => entry.id === taskId) as
      WorkspaceMyWorkTaskItem | undefined
    assert.equal(activeTask?.sodEvidence?.status, 'fallback_approved')
    assert.equal(activeTask?.sodEvidence?.reason, 'single_active_agent')
    assert.equal(typeof activeTask?.sodEvidence?.recordedAt, 'string')
    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: soloId, outcome: 'pass', executedChecks: ['TP'] })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: soloId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const task = await service.getTaskByIdAsync(taskId)
    const routing = task?.metadata?.routing as Record<string, unknown>
    assert.equal(task?.status, 'done')
    assert.equal(routing.allowSodRelaxation, true)
    assert.equal(routing.sodRelaxationReason, 'single_active_agent')
  } finally {
    await memoryDb.close()
  }
})

test('single usable multi-role agent can complete when stale ghost agents remain active', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const soloId = 'agent-usable-solo'
    const ghostId = 'agent-stale-ghost'
    setupWorkspace(memoryDb, soloId)
    registerAgent(memoryDb, soloId, ['lead', 'dev', 'reviewer', 'qa'])
    registerAgent(memoryDb, ghostId, ['reviewer', 'qa'])
    const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    memoryDb.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(stale, ghostId)

    const taskId = 'task-usable-solo'
    service.createTask({
      id: taskId,
      listId,
      title: 'Usable single-agent solo task',
      status: 'ready',
      actorAgentId: soloId,
      metadata: {
        workspaceId,
        assignedAgentId: soloId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'non_git'
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: soloId })
    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: soloId, outcome: 'pass', executedChecks: ['TP'] })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: soloId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const task = await service.getTaskByIdAsync(taskId)
    const routing = task?.metadata?.routing as Record<string, unknown>
    assert.equal(task?.status, 'done')
    assert.equal(routing.allowSodRelaxation, true)
    assert.equal(routing.sodRelaxationReason, 'single_active_agent')
  } finally {
    await memoryDb.close()
  }
})

test('explicit solo workflow marker permits same-agent review and QA even with other active agents', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const soloId = 'agent-explicit-solo'
    const otherId = 'agent-other'
    setupWorkspace(memoryDb, soloId)
    registerAgent(memoryDb, soloId, ['dev', 'reviewer', 'qa'])
    registerAgent(memoryDb, otherId, ['reviewer', 'qa'])

    const taskId = 'task-explicit-solo'
    service.createTask({
      id: taskId,
      listId,
      title: 'Explicit solo workflow task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        assignedAgentId: soloId,
        requiredRoles: ['dev'],
        workflowMode: 'solo',
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'non_git'
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: soloId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: soloId })
    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: soloId, outcome: 'pass', executedChecks: ['TP'] })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: soloId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const task = await service.getTaskByIdAsync(taskId)
    const routing = task?.metadata?.routing as Record<string, unknown>
    assert.equal(task?.status, 'done')
    assert.equal(routing.allowSodRelaxation, true)
    assert.equal(routing.sodRelaxationReason, 'explicit_solo_workflow')
  } finally {
    await memoryDb.close()
  }
})

test('lead can explicitly override SoD with an audited relaxation reason', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead-override'
    const otherId = 'agent-other-override'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead', 'dev', 'reviewer', 'qa'])
    registerAgent(memoryDb, otherId, ['reviewer', 'qa'])

    const taskId = 'task-lead-sod-override'
    service.createTask({
      id: taskId,
      listId,
      title: 'Lead SoD override task',
      status: 'ready',
      actorAgentId: leadId,
      metadata: {
        workspaceId,
        assignedAgentId: leadId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        completionPolicy: 'non_git',
        routing: {
          allowSodRelaxation: true,
          sodRelaxationReason: 'lead_approved_solo_checkpoint'
        }
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: leadId })
    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: leadId, outcome: 'pass', executedChecks: ['TP'] })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: leadId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const task = await service.getTaskByIdAsync(taskId)
    const routing = task?.metadata?.routing as Record<string, unknown>
    assert.equal(task?.status, 'done')
    assert.equal(routing.allowSodRelaxation, true)
    assert.equal(routing.sodRelaxationReason, 'lead_approved_solo_checkpoint')
  } finally {
    await memoryDb.close()
  }
})

test('same multi-role agent cannot claim review after implementing or QA after reviewing', async () => {
  const { memoryDb, service } = await createTestService()
  try {
    const leadId = 'agent-lead'
    const multiId = 'agent-multi'
    const reviewerId = 'agent-reviewer'
    const qaId = 'agent-qa'
    setupWorkspace(memoryDb, leadId)
    registerAgent(memoryDb, leadId, ['lead'])
    registerAgent(memoryDb, multiId, ['dev', 'reviewer', 'qa'])
    registerAgent(memoryDb, reviewerId, ['reviewer', 'qa'])
    registerAgent(memoryDb, qaId, ['qa'])

    const taskId = 'task-multi-role-chain'
    service.createTask({
      id: taskId,
      listId,
      title: 'Multi-role chain task',
      status: 'ready',
      actorAgentId: multiId,
      metadata: {
        workspaceId,
        assignedAgentId: multiId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: taskId, actorAgentId: leadId, metadata: { completionPolicy: 'non_git' } })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: multiId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: multiId })
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: multiId })
    }, /cannot review their own implementation/)

    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })
    const report = await service.workspaceIdleReport(workspaceId)
    const qaReadyTask = report.actionableTasks.ready_for_qa.find((entry) => entry.id === taskId)
    assert.deepEqual(qaReadyTask?.sodEvidence, { status: 'clean' })
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: reviewerId })
    }, /cannot self-QA a review they performed/)

    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })
    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: qaId, outcome: 'pass', executedChecks: ['TP'] })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: qaId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })
    const task = await service.getTaskByIdAsync(taskId)
    assert.equal(task?.status, 'done')
  } finally {
    await memoryDb.close()
  }
})
