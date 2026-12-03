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

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    mcpSessionId: 'mcp:test'
  })
  const workspaceId = `ws-active-recovery-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'Active Recovery', paths: ['/tmp/active-recovery'] })
  const lead = await service.registerAgentInstance({
    workspaceId,
    family: 'codex',
    roles: ['lead'],
    claimLeadIfMissing: true,
    metadata: { nonTerminal: true }
  })
  const dev = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    metadata: { nonTerminal: true }
  })
  const reviewer = await service.registerAgentInstance({
    workspaceId,
    family: 'codex',
    roles: ['reviewer'],
    metadata: { nonTerminal: true }
  })
  const qa = await service.registerAgentInstance({
    workspaceId,
    family: 'antigravity',
    roles: ['qa'],
    metadata: { nonTerminal: true }
  })
  for (const agent of [lead, dev, reviewer, qa]) {
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
  }
  return { db, service, workspaceId, lead, dev, reviewer, qa }
}

function expireAgent(db: Awaited<ReturnType<typeof createTestMemoryDb>>, agentId: string): void {
  const now = new Date().toISOString()
  db.raw().prepare(`
    UPDATE agent_instances
    SET status = 'expired', expires_at = ?, updated_at = ?
    WHERE id = ?
  `).run(now, now, agentId)
}

function createReadyTask(service: MemoryService, workspaceId: string, assigneeId: string, title: string) {
  return service.createTask({
    listId: `work::workspace-${workspaceId}`,
    title,
    status: 'ready',
    metadata: {
      workspaceId,
      assignedAgentId: assigneeId,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['done'],
      testPlan: ['verify']
    }
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

test('assignmentRecovery demotes in_progress to ready with system provenance while manual demote stays invalid', async () => {
  const { db, service, workspaceId, lead, dev } = await setup()
  try {
    const task = createReadyTask(service, workspaceId, dev.id, 'Recover active implementation')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })

    assert.throws(
      () => service.updateTask({ id: task.id, status: 'ready', actorAgentId: lead.id, actorAgent: 'codex' }),
      /Invalid task status transition: in_progress -> ready/
    )

    expireAgent(db, dev.id)

    const recovered = service.updateTask({
      id: task.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: { enabled: true, reason: 'dead assignee' }
    })

    assert.equal(recovered.status, 'ready')
    assert.equal(recovered.lastMcpSessionId, 'system:assignment-recovery')
    assert.equal(recovered.metadata?.assignedAgentId, undefined)
    assert.equal(recovered.metadata?.assignmentRecoveredFrom, dev.id)
    assert.equal(recovered.metadata?.assignmentRecoveredTo, undefined)
    assert.equal(recovered.metadata?.assignmentRecoveryReason, 'dead assignee')
    assert.equal((recovered.metadata?.routing as any)?.previousAssignedAgentId, dev.id)

    const events = service.listTaskEvents(`work::workspace-${workspaceId}`, 10)
    const event = events.find((entry) => entry.taskId === task.id && (entry.payload as any)?.assignmentRecovery)
    assert.equal((event?.payload as any)?.assignmentRecovery?.mode, 'unassigned_to_stage_queue')
  } finally {
    await db.close()
  }
})

test('assignmentRecovery rejects public task_update calls without an authenticated lead actor', async () => {
  const { db, service, workspaceId, dev } = await setup()
  try {
    const task = createReadyTask(service, workspaceId, dev.id, 'Reject unauthenticated recovery')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    expireAgent(db, dev.id)

    assert.throws(
      () => service.updateTask({ id: task.id, assignmentRecovery: true }),
      /assignmentRecovery requires an authenticated lead actor/
    )

    const unchanged = service['getTaskById'](task.id)
    assert.equal(unchanged?.status, 'in_progress')
    assert.equal(unchanged?.metadata?.assignedAgentId, dev.id)
    assert.equal(unchanged?.lastMcpSessionId, 'mcp:test')
  } finally {
    await db.close()
  }
})

test('assignmentRecovery returns active reviewer and QA tasks to their stage queues', async () => {
  const { db, service, workspaceId, lead, dev, reviewer, qa } = await setup()
  try {
    const reviewTask = createReadyTask(service, workspaceId, dev.id, 'Recover active review')
    service.updateTask({ id: reviewTask.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    service.updateTask({ id: reviewTask.id, status: 'ready_for_review', actorAgentId: dev.id, actorAgent: 'claude' })
    service.updateTask({ id: reviewTask.id, status: 'review_in_progress', actorAgentId: reviewer.id, actorAgent: 'codex' })
    expireAgent(db, reviewer.id)

    const reviewRecovered = service.updateTask({
      id: reviewTask.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: true
    })
    assert.equal(reviewRecovered.status, 'ready_for_review')
    assert.deepEqual(reviewRecovered.metadata?.requiredRoles, ['reviewer'])
    assert.equal(reviewRecovered.metadata?.assignedAgentId, undefined)
    assert.equal(reviewRecovered.metadata?.lastImplementerAgentId, dev.id)
    assert.equal(reviewRecovered.metadata?.assignmentRecoveredFrom, reviewer.id)

    const qaReviewer = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['reviewer'],
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: qaReviewer.id, sessionId: `${qaReviewer.id}-session` })

    const qaTask = createReadyTask(service, workspaceId, dev.id, 'Recover active QA')
    service.updateTask({ id: qaTask.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    service.updateTask({ id: qaTask.id, status: 'ready_for_review', actorAgentId: dev.id, actorAgent: 'claude' })
    service.updateTask({ id: qaTask.id, status: 'review_in_progress', actorAgentId: qaReviewer.id, actorAgent: 'codex' })
    service.updateTask({ id: qaTask.id, status: 'ready_for_qa', actorAgentId: qaReviewer.id, actorAgent: 'codex' })
    service.updateTask({ id: qaTask.id, status: 'qa_in_progress', actorAgentId: qa.id, actorAgent: 'antigravity' })
    expireAgent(db, qa.id)

    const qaRecovered = service.updateTask({
      id: qaTask.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: true
    })
    assert.equal(qaRecovered.status, 'ready_for_qa')
    assert.deepEqual(qaRecovered.metadata?.requiredRoles, ['qa'])
    assert.equal(qaRecovered.metadata?.assignedAgentId, undefined)
    assert.equal(qaRecovered.metadata?.lastReviewerAgentId, qaReviewer.id)
    assert.equal(qaRecovered.metadata?.lastImplementerAgentId, dev.id)
    assert.equal(qaRecovered.metadata?.assignmentRecoveredFrom, qa.id)
  } finally {
    await db.close()
  }
})

test('assignmentRecovery can hand an active task to a replacement assignee', async () => {
  const { db, service, workspaceId, lead, dev } = await setup()
  try {
    const replacement = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: replacement.id, sessionId: `${replacement.id}-session` })

    const task = createReadyTask(service, workspaceId, dev.id, 'Recover to replacement')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    expireAgent(db, dev.id)

    const recovered = service.updateTask({
      id: task.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: { replacementAgentId: replacement.id, reason: 'operator-selected replacement' }
    })

    assert.equal(recovered.status, 'in_progress')
    assert.equal(recovered.metadata?.assignedAgentId, replacement.id)
    assert.equal(recovered.metadata?.assignmentRecoveredFrom, dev.id)
    assert.equal(recovered.metadata?.assignmentRecoveredTo, replacement.id)
    assert.equal((recovered.metadata?.routing as any)?.assignedAgentId, replacement.id)
  } finally {
    await db.close()
  }
})

test('assignmentRecovery refuses a healthy dispatchable assignee', async () => {
  const { db, service, workspaceId, lead, dev } = await setup()
  try {
    const task = createReadyTask(service, workspaceId, dev.id, 'Healthy active task')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })

    assert.throws(
      () => service.updateTask({
        id: task.id,
        actorAgentId: lead.id,
        actorAgent: 'codex',
        assignmentRecovery: true
      }),
      /assigned agent is still dispatchable/
    )
  } finally {
    await db.close()
  }
})

test('assignmentRecovery can reassign a healthy wrong-owner in_progress claim with explicit reason', async () => {
  const { db, service, workspaceId, lead, dev } = await setup()
  try {
    const intended = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: intended.id, sessionId: `${intended.id}-session` })

    const task = createReadyTask(service, workspaceId, intended.id, 'Recover wrong owner')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    const wrongClaim = service['getTaskById'](task.id)
    assert.equal(wrongClaim?.status, 'in_progress')
    assert.equal(wrongClaim?.metadata?.assignedAgentId, dev.id)

    assert.throws(
      () => service.updateTask({
        id: task.id,
        actorAgentId: lead.id,
        actorAgent: 'codex',
        assignmentRecovery: { replacementAgentId: intended.id }
      }),
      /wrong-owner reassignment requires explicit reason/
    )

    const recovered = service.updateTask({
      id: task.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: {
        replacementAgentId: intended.id,
        reason: 'wrong agent claimed task while intended agent had task-owned WIP'
      }
    })

    assert.equal(recovered.status, 'in_progress')
    assert.equal(recovered.metadata?.assignedAgentId, intended.id)
    assert.equal(recovered.metadata?.assignmentRecoveredFrom, dev.id)
    assert.equal(recovered.metadata?.assignmentRecoveredTo, intended.id)
    assert.equal(recovered.metadata?.assignmentRecoveryReason, 'wrong agent claimed task while intended agent had task-owned WIP')
    assert.equal(recovered.metadata?.assignmentRecoveryKind, 'wrong_agent_claim_collision')
    assert.equal((recovered.metadata?.routing as any)?.previousAssignedAgentId, dev.id)
    assert.equal((recovered.metadata?.routing as any)?.assignedAgentId, intended.id)

    const oldWork = await service.workspaceMyWork(workspaceId, dev.id, 10, { includeRecentResults: false })
    assert.equal(oldWork.ok, true)
    assert.equal(oldWork.assignedToMe.some((entry) => entry.id === task.id), false)
    assert.equal(oldWork.myInProgress.some((entry) => entry.id === task.id), false)

    const intendedWork = await service.workspaceMyWork(workspaceId, intended.id, 10, { includeRecentResults: false })
    assert.equal(intendedWork.ok, true)
    assert.equal(intendedWork.assignedToMe.some((entry) => entry.id === task.id), true)
    assert.equal(intendedWork.myInProgress.some((entry) => entry.id === task.id), true)

    const events = service.listTaskEvents(`work::workspace-${workspaceId}`, 20)
    const event = events.find((entry) => entry.taskId === task.id && (entry.payload as any)?.assignmentRecovery?.kind === 'wrong_agent_claim_collision')
    assert.equal((event?.payload as any)?.assignmentRecovery?.fromAgentId, dev.id)
    assert.equal((event?.payload as any)?.assignmentRecovery?.toAgentId, intended.id)
  } finally {
    await db.close()
  }
})

// Pins task 92962d60: the *system* stale-assignment sweep (recoverTasksFromStaleAssignmentsSqlite,
// triggered by expireStaleAgents on a TTL-expired session) runs over every non-terminal task
// assigned to a stale agent, including ones already 'blocked' -- remapStatusAfterAssignmentRecovery
// leaves 'blocked' unchanged, so the task stays blocked after recovery. Before the fix, the
// recovery block unconditionally deleted metadata.blockedReason regardless of whether the status
// actually changed, so a blocked task lost its only recorded reason for being blocked. This is a
// different code path from `assignmentRecovery: true` on task_update (applyActiveAssignmentRecovery
// in tasks-crud.ts), which is gated to in_progress/review_in_progress/qa_in_progress and can never
// reach a 'blocked' task at all -- that gate is why this test goes through expireStaleAgents
// instead.
test('stale-assignment sweep does not erase blockedReason from a task that stays blocked', async () => {
  const { db, service, workspaceId, dev } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Blocked pending operator decision',
      status: 'ready',
      actorAgent: 'claude',
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        blockedReason: 'Waiting for operator to choose a presentation format'
      }
    })
    service.updateTask({ id: task.id, status: 'blocked', actorAgentId: dev.id, actorAgent: 'claude' })

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET updated_at = ?, pid = -1 WHERE id = ?').run(oldDate, `${dev.id}-session`)

    await service.expireStaleAgents(workspaceId)

    const recovered = service['getTaskById'](task.id)
    assert.equal(recovered?.status, 'blocked', 'a blocked task must stay blocked after stale-assignment recovery')
    assert.equal(
      recovered?.metadata?.blockedReason,
      'Waiting for operator to choose a presentation format',
      'blockedReason describes the work, not the assignee, and must survive recovery'
    )
    assert.equal(recovered?.metadata?.assignedAgentId, undefined, 'the stale assignee is still cleared')
    assert.equal(recovered?.metadata?.assignmentRecoveredFrom, dev.id)
  } finally {
    await db.close()
  }
})

test('task claim rejects a second active owner with current owner details', async () => {
  const { db, service, workspaceId, dev } = await setup()
  try {
    const secondDev = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: secondDev.id, sessionId: `${secondDev.id}-session` })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Reject double claim',
      status: 'ready',
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    const claimed = service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    assert.equal(claimed.status, 'in_progress')
    assert.equal(claimed.metadata?.assignedAgentId, dev.id)

    assert.throws(
      () => service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: secondDev.id, actorAgent: 'codex' }),
      new RegExp(`Task ${task.id} claim rejected: current status is in_progress; current owner is .*${escapeRegExp(dev.id)}`)
    )
  } finally {
    await db.close()
  }
})

test('task claim clears stale assignment recovery metadata for the active owner', async () => {
  const { db, service, workspaceId, dev } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Clear stale recovery metadata',
      status: 'ready',
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        assignmentRecoveredFrom: 'old-agent',
        assignmentRecoveredTo: 'stale-other-agent',
        assignmentRecoveredAt: '2026-01-01T00:00:00.000Z',
        assignmentReclaimedAt: '2026-01-01T00:00:00.000Z',
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    const claimed = service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })

    assert.equal(claimed.status, 'in_progress')
    assert.equal(claimed.metadata?.assignedAgentId, dev.id)
    assert.equal((claimed.metadata?.routing as any)?.assignedAgentId, dev.id)
    assert.equal(claimed.metadata?.assignmentRecoveredFrom, undefined)
    assert.equal(claimed.metadata?.assignmentRecoveredTo, undefined)
    assert.equal(claimed.metadata?.assignmentRecoveredAt, undefined)
    assert.equal(claimed.metadata?.assignmentReclaimedAt, undefined)
  } finally {
    await db.close()
  }
})

test('lead view points active dead assignments at assignmentRecovery instead of blocked cycling', async () => {
  const { db, service, workspaceId, lead, dev } = await setup()
  try {
    const task = createReadyTask(service, workspaceId, dev.id, 'Lead recovery hint')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    expireAgent(db, dev.id)

    const work = await service.workspaceMyWork(workspaceId, lead.id, 10, { detail: 'full' })
    assert.equal(work.ok, true)
    const stale = work.leadView?.staleAssignments.find((entry) => entry.id === task.id)
    assert.ok(stale, 'active task with dead assignee must be surfaced')
    assert.match(stale.recoverySuggestion || '', /assignmentRecovery/)
    assert.match(stale.recoverySuggestion || '', /stage queue/)
  } finally {
    await db.close()
  }
})
