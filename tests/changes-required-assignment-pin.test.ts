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
    semantic: semanticDisabled
  })
  const workspaceId = `ws-cr-pin-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'Changes Required Pin', paths: ['/tmp/cr-pin'] })
  const implementer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
  const pinnedDev = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['reviewer'] })
  for (const agent of [implementer, pinnedDev, reviewer]) {
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
  }
  return { db, service, workspaceId, implementer, pinnedDev, reviewer }
}

function expireAgent(db: Awaited<ReturnType<typeof createTestMemoryDb>>, agentId: string): void {
  const now = new Date().toISOString()
  db.raw().prepare(`
    UPDATE agent_instances
    SET status = 'expired', expires_at = ?, updated_at = ?
    WHERE id = ?
  `).run(now, now, agentId)
}

function createReviewedTask(service: MemoryService, workspaceId: string, implementerId: string) {
  const task = service.createTask({
    listId: `work::workspace-${workspaceId}`,
    title: 'Work needing rework',
    status: 'ready',
    actorAgentId: implementerId,
    metadata: {
      workspaceId,
      assignedAgentId: implementerId,
      requiredRoles: ['dev'],
      routing: { assignedAgentId: implementerId, requiredRoles: ['dev'] },
      acceptanceCriteria: ['done'],
      testPlan: ['verify']
    }
  })
  service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: implementerId })
  service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: implementerId })
  return task
}

// Attempt 1 of the reproduction: the pin passed in the SAME call as the transition.
test('changes_required honours an explicit assignedAgentId pin instead of the remembered implementer', async () => {
  const { db, service, workspaceId, implementer, pinnedDev, reviewer } = await setup()
  try {
    const task = createReviewedTask(service, workspaceId, implementer.id)
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    const changesRequired = service.updateTask({
      id: task.id,
      status: 'changes_required',
      actorAgentId: reviewer.id,
      metadata: { assignedAgentId: pinnedDev.id }
    })

    assert.equal(changesRequired.metadata?.assignedAgentId, pinnedDev.id)
    assert.equal((changesRequired.metadata?.routing as any)?.assignedAgentId, pinnedDev.id)
    // History is still remembered, it just no longer outranks the caller's decision.
    assert.equal((changesRequired.metadata?.routing as any)?.implementationAssignedAgentId, implementer.id)
  } finally {
    await db.close()
  }
})

// Attempt 2 of the reproduction: a metadata-only re-pin on an already-changes_required task. This
// is the shape whose receipt listed only historyRef and routing as changed, i.e. the pin was
// discarded rather than overridden.
test('a metadata-only re-pin on an already-changes_required task is applied, not discarded', async () => {
  const { db, service, workspaceId, implementer, pinnedDev, reviewer } = await setup()
  try {
    const task = createReviewedTask(service, workspaceId, implementer.id)
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const changesRequired = service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    assert.equal(changesRequired.metadata?.assignedAgentId, implementer.id)

    const repinned = service.updateTask({
      id: task.id,
      status: 'changes_required',
      actorAgentId: reviewer.id,
      metadata: { assignedAgentId: pinnedDev.id }
    })

    assert.equal(repinned.metadata?.assignedAgentId, pinnedDev.id)
    assert.equal((repinned.metadata?.routing as any)?.assignedAgentId, pinnedDev.id)
  } finally {
    await db.close()
  }
})

// The observed failure assigned antigravity-codorq-runtime-110, an expired identity sharing a
// displayName with a live agent. Selection must key on the live instance, not on history.
test('changes_required never parks rework on an unreachable remembered implementer', async () => {
  const { db, service, workspaceId, implementer, reviewer } = await setup()
  try {
    const task = createReviewedTask(service, workspaceId, implementer.id)
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    expireAgent(db, implementer.id)

    const changesRequired = service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })

    assert.equal(changesRequired.metadata?.assignedAgentId, undefined)
    assert.equal((changesRequired.metadata?.routing as any)?.assignedAgentId, undefined)
    // Unassigned but role-pullable is the correct outcome: any live dev can take the rework.
    assert.deepEqual(changesRequired.metadata?.requiredRoles, ['dev'])
  } finally {
    await db.close()
  }
})

// An explicit pin beats the liveness filter's fallback too: pinning a live agent while the
// remembered implementer is gone must route to the pin rather than unassigning.
test('changes_required prefers an explicit pin over unassigning when the implementer is gone', async () => {
  const { db, service, workspaceId, implementer, pinnedDev, reviewer } = await setup()
  try {
    const task = createReviewedTask(service, workspaceId, implementer.id)
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    expireAgent(db, implementer.id)

    const changesRequired = service.updateTask({
      id: task.id,
      status: 'changes_required',
      actorAgentId: reviewer.id,
      metadata: { assignedAgentId: pinnedDev.id }
    })

    assert.equal(changesRequired.metadata?.assignedAgentId, pinnedDev.id)
  } finally {
    await db.close()
  }
})

// Guard: an explicit CLEAR must keep winning. This is documented precedence and predates the fix.
test('an explicit assignedAgentId clear still wins on changes_required', async () => {
  const { db, service, workspaceId, implementer, reviewer } = await setup()
  try {
    const task = createReviewedTask(service, workspaceId, implementer.id)
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    const changesRequired = service.updateTask({
      id: task.id,
      status: 'changes_required',
      actorAgentId: reviewer.id,
      metadata: { assignedAgentId: null }
    })

    assert.equal(changesRequired.metadata?.assignedAgentId, undefined)
    assert.equal((changesRequired.metadata?.routing as any)?.assignedAgentId, undefined)
  } finally {
    await db.close()
  }
})

// A displayName belonging to the previous assignee must not survive an id change. Observed on a
// lead assignmentRecovery receipt: the replacement's id beside the replaced agent's displayName.
test('a stale assignedDisplayName does not survive a changes_required pin to another agent', async () => {
  const { db, service, workspaceId, implementer, pinnedDev, reviewer } = await setup()
  try {
    const task = createReviewedTask(service, workspaceId, implementer.id)
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const changesRequired = service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })

    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        ...changesRequired.metadata,
        assignedDisplayName: 'stale-previous-assignee',
        routing: {
          ...(changesRequired.metadata?.routing as Record<string, unknown>),
          assignedDisplayName: 'stale-previous-assignee'
        }
      }),
      task.id
    )

    const repinned = service.updateTask({
      id: task.id,
      status: 'changes_required',
      actorAgentId: reviewer.id,
      metadata: { assignedAgentId: pinnedDev.id }
    })

    assert.equal(repinned.metadata?.assignedAgentId, pinnedDev.id)
    assert.notEqual(repinned.metadata?.assignedDisplayName, 'stale-previous-assignee')
    assert.notEqual((repinned.metadata?.routing as any)?.assignedDisplayName, 'stale-previous-assignee')
  } finally {
    await db.close()
  }
})

// The same defect on the recovery path: assignmentRecovery wrote the replacement's id while
// leaving the replaced agent's displayName in place.
test('lead assignmentRecovery moves the displayName with the id', async () => {
  const { db, service, workspaceId, implementer, pinnedDev } = await setup()
  try {
    const lead = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['lead'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId: `${lead.id}-session` })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Task stranded on a departed implementer',
      status: 'ready',
      actorAgentId: implementer.id,
      metadata: {
        workspaceId,
        assignedAgentId: implementer.id,
        assignedDisplayName: implementer.displayName || implementer.id,
        requiredRoles: ['dev'],
        routing: {
          assignedAgentId: implementer.id,
          assignedDisplayName: implementer.displayName || implementer.id,
          requiredRoles: ['dev']
        },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
    expireAgent(db, implementer.id)

    const recovered = await service.updateTaskAsync({
      id: task.id,
      actorAgentId: lead.id,
      assignmentRecovery: { enabled: true, replacementAgentId: pinnedDev.id, reason: 'implementer departed' }
    })

    assert.equal(recovered.metadata?.assignedAgentId, pinnedDev.id)
    const recoveredDisplayName = recovered.metadata?.assignedDisplayName
    assert.notEqual(recoveredDisplayName, implementer.displayName || implementer.id)
    if (pinnedDev.displayName) {
      assert.equal(recoveredDisplayName, pinnedDev.displayName)
    }
  } finally {
    await db.close()
  }
})
