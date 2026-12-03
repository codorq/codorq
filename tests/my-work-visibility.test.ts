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

test('workspace_my_work should surface status-derived tasks for reviewer and qa roles', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-my-work-visibility'
    service.upsertWorkspace({
      id: wsId,
      title: 'Test My Work Visibility',
      paths: ['/tmp/ws-my-work-visibility']
    })

    // 1. Create tasks with implementer role = 'dev'
    const reviewTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev', 'reviewer', 'qa'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const qaTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'QA task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev', 'reviewer', 'qa'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    // 2. Transition tasks through the implementation phase
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev']
    })

    // Review task -> ready_for_review
    service.updateTask({ id: reviewTask.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })
    service.updateTask({ id: reviewTask.id, status: 'ready_for_review', actorAgentId: dev.id, actorAgent: 'codex' })

    // QA task -> ready_for_qa (via review_in_progress)
    const reviewerAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer']
    })
    service.updateTask({ id: qaTask.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'codex' })
    service.updateTask({ id: qaTask.id, status: 'ready_for_review', actorAgentId: dev.id, actorAgent: 'codex' })
    service.updateTask({
      id: qaTask.id,
      status: 'review_in_progress',
      actorAgentId: reviewerAgent.id,
      actorAgent: 'claude',
      metadata: { assignedAgentId: reviewerAgent.id }
    })
    service.updateTask({
      id: qaTask.id,
      status: 'ready_for_qa',
      actorAgentId: reviewerAgent.id,
      actorAgent: 'claude',
      metadata: { assignedAgentId: null }
    })

    // 3. Register a reviewer and check workspace_my_work
    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['reviewer'],
      model: 'Gemini 3.5 Flash (High)',
      metadata: { effortLevel: 'high' }
    })
    await service.startRuntimeSessionAsync({
      agentId: reviewer.id,
      workspaceId: wsId,
      sessionId: 'reviewer-live'
    })
    const reviewerWork = await service.workspaceMyWork(wsId, reviewer.id)
    assert.equal(reviewerWork.ok, true)
    assert.equal(reviewerWork.family, 'antigravity')
    assert.deepEqual(reviewerWork.roles, ['reviewer'])
    assert.equal(reviewerWork.model, 'Gemini 3.5 Flash (High)')
    assert.equal(reviewerWork.effortLevel, 'high')
    const reviewerReady = reviewerWork.readyForMyRoles.reviewer || []
    
    const reviewerHasReviewTask = reviewerWork.assignedToMe.some(t => t.id === reviewTask.id) || reviewerReady.some(t => t.id === reviewTask.id)
    const reviewerHasQaTask = reviewerWork.assignedToMe.some(t => t.id === qaTask.id) || reviewerReady.some(t => t.id === qaTask.id)
    assert.ok(reviewerHasReviewTask, 'Reviewer should see ready_for_review task in assignedToMe or reviewer lane')
    assert.ok(!reviewerHasQaTask, 'Reviewer should NOT see ready_for_qa task in assignedToMe or reviewer lane')

    // 4. Register a QA agent and check workspace_my_work
    const qa = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['qa']
    })
    await service.startRuntimeSessionAsync({
      agentId: qa.id,
      workspaceId: wsId,
      sessionId: 'qa-live'
    })
    const qaWork = await service.workspaceMyWork(wsId, qa.id)
    assert.equal(qaWork.ok, true)
    const qaReady = qaWork.readyForMyRoles.qa || []

    const qaHasQaTask = qaWork.assignedToMe.some(t => t.id === qaTask.id) || qaReady.some(t => t.id === qaTask.id)
    const qaHasReviewTask = qaWork.assignedToMe.some(t => t.id === reviewTask.id) || qaReady.some(t => t.id === reviewTask.id)
    assert.ok(qaHasQaTask, 'QA agent should see ready_for_qa task in assignedToMe or qa lane')
    assert.ok(!qaHasReviewTask, 'QA agent should NOT see ready_for_review task in assignedToMe or qa lane')

  } finally {
    await db.close()
  }
})

test('reviewRouting assignee becomes a durable reviewer assignment', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-review-routing-assignment'
    service.upsertWorkspace({ id: wsId, title: 'Review routing assignment', paths: ['/tmp/ws-review-routing-assignment'] })
    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId: 'review-routing-reviewer'
    })
    const implementer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'review-routing-implementer'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewer.id, sessionId: 'review-routing-reviewer' })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review-routed task',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgentId: implementer.id,
      actorAgent: 'codex'
    })
    service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: implementer.id,
      actorAgent: 'codex',
      metadata: {
        reviewRouting: {
          assignedAgentId: reviewer.id,
          assignedDisplayName: reviewer.displayName
        }
      }
    })

    const myWork = await service.workspaceMyWork(wsId, reviewer.id)
    assert.equal(myWork.ok, true)
    assert.ok(
      myWork.assignedToMe.some((candidate) => candidate.id === task.id),
      'reviewRouting.assignedAgentId must be promoted to the reviewer assignedToMe queue'
    )
  } finally {
    await db.close()
  }
})

test('workspace_my_work ignores stale terminal assignments while keeping active review and QA assignments', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })

  try {
    const wsId = 'ws-my-work-terminal-assignment-filter'
    service.upsertWorkspace({
      id: wsId,
      title: 'Terminal Assignment Filter',
      paths: ['/tmp/ws-my-work-terminal-assignment-filter']
    })
    const listId = `work::workspace-${wsId}`
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer', 'qa'],
      sessionId: 'terminal-filter-agent'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'terminal-filter-agent'
    })

    const cancelled = service.createTask({
      listId,
      title: 'Cancelled stale assignment',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agent.id,
        assignedDisplayName: agent.displayName,
        routing: {
          assignedAgentId: agent.id,
          assignedDisplayName: agent.displayName
        },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: cancelled.id, status: 'cancelled', actorAgentId: agent.id })

    const reviewTask = service.createTask({
      listId,
      title: 'Active review assignment',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['reviewer'],
        assignedAgentId: agent.id,
        assignedDisplayName: agent.displayName,
        routing: {
          requiredRoles: ['reviewer'],
          assignedAgentId: agent.id,
          assignedDisplayName: agent.displayName
        },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    const qaTask = service.createTask({
      listId,
      title: 'Active QA assignment',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['qa'],
        assignedAgentId: agent.id,
        assignedDisplayName: agent.displayName,
        routing: {
          requiredRoles: ['qa'],
          assignedAgentId: agent.id,
          assignedDisplayName: agent.displayName
        },
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_review', reviewTask.id)
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_qa', qaTask.id)

    const work = await service.workspaceMyWork(wsId, agent.id, 20, { detail: 'full' })
    assert.equal(work.ok, true)
    const assignedIds = work.assignedToMe.map((entry) => entry.id)
    assert.deepEqual(new Set(assignedIds), new Set([reviewTask.id, qaTask.id]))
    assert.equal(assignedIds.includes(cancelled.id), false, 'cancelled stale assignments must not appear in assignedToMe')
    assert.equal(work.myInProgress.length, 0, 'ready stage assignments should not be reported as myInProgress')
  } finally {
    await db.close()
  }
})

// A fix routed back to its implementer can carry only routing.implementationAssignedAgentId, the
// lane pin dispatch honours. The pull queue has to read the same pin, or every idle dev is offered
// the pinned agent's rework (task c394bc51, observed on eb7980dc).
test('a lane-pinned changes_required fix is pulled only by its pinned implementer while that pin holds', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    schedulerDisabled: true
  } as any)
  try {
    const wsId = 'ws-lane-pin-pull'
    service.upsertWorkspace({ id: wsId, title: 'Lane pin pull', paths: ['/tmp/ws-lane-pin-pull'] })
    const register = (roles: string[], sessionId: string) =>
      service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: roles as any, sessionId, metadata: { nonTerminal: true } })
    const pinned = await register(['dev'], 'lane-pinned')
    const bystander = await register(['dev'], 'lane-bystander')
    const reviewer = await register(['reviewer'], 'lane-reviewer')

    const task = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Lead-routed fix',
      status: 'ready',
      metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: pinned.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: pinned.id, metadata: { evidence: { branch: 'b', commit: 'c' } } })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    const current = await service.getTaskByIdAsync(task.id)
    await service.updateTaskAsync({
      id: task.id,
      actorAgentId: reviewer.id,
      assignedAgentId: null,
      metadata: { routing: { ...((current?.metadata?.routing as Record<string, unknown>) || {}), assignedAgentId: undefined, implementationAssignedAgentId: pinned.id } }
    })
    const shaped = await service.getTaskByIdAsync(task.id)
    assert.equal(shaped?.status, 'changes_required')
    assert.equal(shaped?.metadata?.assignedAgentId, undefined, 'precondition: no top-level assignment, only the lane pin')
    assert.equal((shaped?.metadata?.routing as Record<string, unknown>)?.implementationAssignedAgentId, pinned.id)

    const pulledBy = async (agentId: string) => {
      const work = await service.workspaceMyWork(wsId, agentId, 20, { detail: 'compact' })
      assert.equal(work.ok, true)
      if (!work.ok) return []
      return Object.values(work.readyForMyRoles).flat().map((row) => row.id)
    }
    assert.ok(!(await pulledBy(bystander.id)).includes(task.id), 'a bystander dev is not offered the pinned fix')
    const pinnedWork = await service.workspaceMyWork(wsId, pinned.id, 20, { detail: 'compact' })
    assert.equal(pinnedWork.ok, true)
    if (pinnedWork.ok) {
      const visible = [...pinnedWork.assignedToMe, ...Object.values(pinnedWork.readyForMyRoles).flat()].map((row) => row.id)
      assert.ok(visible.includes(task.id), 'the pinned implementer still sees its fix')
    }

    // A dead transport is not a liveness verdict: the dispatcher holds the pin (hold_pin), so the
    // queue keeps hiding the fix from bystanders too.
    ;(service as any).db.prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?").run(pinned.id)
    assert.ok(!(await pulledBy(bystander.id)).includes(task.id), 'a transport_dead pin still holds the fix')

    // Once the pinned agent has expired, the dispatcher clears such a pin (clear_pin) and the queue
    // stops honouring it, so the fix is pullable again rather than hidden forever.
    ;(service as any).db.prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(pinned.id)
    assert.ok((await pulledBy(bystander.id)).includes(task.id), 'a lapsed pin does not hide the fix forever')
  } finally {
    await db.close()
  }
})
