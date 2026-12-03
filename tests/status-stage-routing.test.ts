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
  const memoryDb = await createTestMemoryDb()
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const workspaceId = `ws-stage-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'Stage Routing', paths: ['/tmp/stage-routing'] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'] })
  const qa = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['qa'] })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: dev.id, sessionId: `${dev.id}-session` })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: reviewer.id, sessionId: `${reviewer.id}-session` })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: qa.id, sessionId: `${qa.id}-session` })
  return { memoryDb, service, workspaceId, dev, reviewer, qa }
}

test('status-stage routing normalizes review and QA handoff metadata', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const rawDb = memoryDb.raw()
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Stage handoff task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: { assignedAgentId: dev.id, requiredRoles: ['dev'] },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    const readyForReview = service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })

    assert.deepEqual(readyForReview.metadata?.requiredRoles, ['reviewer'])
    assert.equal(readyForReview.metadata?.assignedAgentId, undefined)
    assert.deepEqual((readyForReview.metadata?.routing as any)?.requiredRoles, ['reviewer'])
    assert.equal((readyForReview.metadata?.routing as any)?.assignedAgentId, undefined)
    assert.equal((readyForReview.metadata?.routing as any)?.implementationAssignedAgentId, dev.id)
    assert.deepEqual((readyForReview.metadata?.routing as any)?.implementationRequiredRoles, ['dev'])

    const reviewerBootstrap = await service.workspaceBootstrap(workspaceId, reviewer.id, { lite: true })
    assert.ok(reviewerBootstrap?.tasks?.readyForMyRoles?.reviewer?.some((entry) => entry.id === task.id))

    const reviewInProgress = service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    assert.deepEqual(reviewInProgress.metadata?.requiredRoles, ['reviewer'])
    assert.equal(reviewInProgress.metadata?.assignedAgentId, reviewer.id)
    assert.equal((reviewInProgress.metadata?.routing as any)?.assignedAgentId, reviewer.id)

    rawDb.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        ...reviewInProgress.metadata,
        assignedDisplayName: reviewer.displayName,
        routing: {
          ...(reviewInProgress.metadata?.routing as Record<string, unknown>),
          assignedDisplayName: reviewer.displayName
        }
      }),
      task.id
    )

    const readyForQa = service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    assert.deepEqual(readyForQa.metadata?.requiredRoles, ['qa'])
    assert.equal(readyForQa.metadata?.assignedAgentId, undefined)
    assert.equal(readyForQa.metadata?.assignedDisplayName, undefined)
    assert.deepEqual((readyForQa.metadata?.routing as any)?.requiredRoles, ['qa'])
    assert.equal((readyForQa.metadata?.routing as any)?.assignedAgentId, undefined)
    assert.equal((readyForQa.metadata?.routing as any)?.assignedDisplayName, undefined)
    assert.equal((readyForQa.metadata?.routing as any)?.implementationAssignedAgentId, dev.id)

    const qaBootstrap = await service.workspaceBootstrap(workspaceId, qa.id, { lite: true })
    assert.ok(qaBootstrap?.tasks?.readyForMyRoles?.qa?.some((entry) => entry.id === task.id))

    const qaInProgress = service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    assert.deepEqual(qaInProgress.metadata?.requiredRoles, ['qa'])
    assert.equal(qaInProgress.metadata?.assignedAgentId, qa.id)
    assert.equal((qaInProgress.metadata?.routing as any)?.assignedAgentId, qa.id)
  } finally {
    await memoryDb.close()
  }
})

test('repeat review prefers the prior reviewer when reachable', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Repeat review task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    const repeatReady = service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    const routing = repeatReady.metadata?.routing as Record<string, unknown>

    assert.deepEqual(repeatReady.metadata?.requiredRoles, ['reviewer'])
    assert.equal(repeatReady.metadata?.assignedAgentId, reviewer.id)
    assert.equal(routing.assignedAgentId, reviewer.id)
    assert.equal(routing.preferredReviewerAgentId, reviewer.id)
    assert.equal(routing.implementationAssignedAgentId, dev.id)
  } finally {
    await memoryDb.close()
  }
})

test('repeat review falls back to role-pull when the prior reviewer is unavailable', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Repeat review fallback task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })

    memoryDb.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(reviewer.id)

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    const repeatReady = service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    const routing = repeatReady.metadata?.routing as Record<string, unknown>

    assert.deepEqual(repeatReady.metadata?.requiredRoles, ['reviewer'])
    assert.equal(repeatReady.metadata?.assignedAgentId, undefined)
    assert.equal(routing.assignedAgentId, undefined)
    assert.equal(routing.preferredReviewerAgentId, undefined)
    assert.equal(routing.implementationAssignedAgentId, dev.id)
  } finally {
    await memoryDb.close()
  }
})

test('repeat QA prefers the prior QA agent when reachable', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    // The reviewer whose review failed QA may not review the correction (task 84423404).
    const correctionReviewer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: correctionReviewer.id, sessionId: `${correctionReviewer.id}-session` })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Repeat QA task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    service.updateTask({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: correctionReviewer.id })
    const repeatReadyQa = service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: correctionReviewer.id })
    const routing = repeatReadyQa.metadata?.routing as Record<string, unknown>

    assert.deepEqual(repeatReadyQa.metadata?.requiredRoles, ['qa'])
    assert.equal(repeatReadyQa.metadata?.assignedAgentId, qa.id)
    assert.equal(routing.assignedAgentId, qa.id)
    assert.equal(routing.preferredQaAgentId, qa.id)
    assert.equal(routing.implementationAssignedAgentId, dev.id)
  } finally {
    await memoryDb.close()
  }
})

test('repeat QA falls back to role-pull when the prior QA agent is unavailable', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    // The reviewer whose review failed QA may not review the correction (task 84423404).
    const correctionReviewer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: correctionReviewer.id, sessionId: `${correctionReviewer.id}-session` })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Repeat QA fallback task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    service.updateTask({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })

    memoryDb.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(qa.id)

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: correctionReviewer.id })
    const repeatReadyQa = service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: correctionReviewer.id })
    const routing = repeatReadyQa.metadata?.routing as Record<string, unknown>

    assert.deepEqual(repeatReadyQa.metadata?.requiredRoles, ['qa'])
    assert.equal(repeatReadyQa.metadata?.assignedAgentId, undefined)
    assert.equal(routing.assignedAgentId, undefined)
    assert.equal(routing.preferredQaAgentId, undefined)
    assert.equal(routing.implementationAssignedAgentId, dev.id)
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing returns changes_required and qa_failed to implementation routing', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Return to implementation task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    const changesRequired = service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    assert.deepEqual(changesRequired.metadata?.requiredRoles, ['dev'])
    assert.equal(changesRequired.metadata?.assignedAgentId, dev.id)
    assert.deepEqual((changesRequired.metadata?.routing as any)?.requiredRoles, ['dev'])
    assert.equal((changesRequired.metadata?.routing as any)?.assignedAgentId, dev.id)

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })

    const qaFailed = service.updateTask({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
    assert.deepEqual(qaFailed.metadata?.requiredRoles, ['dev'])
    assert.equal(qaFailed.metadata?.assignedAgentId, dev.id)
    assert.deepEqual((qaFailed.metadata?.routing as any)?.requiredRoles, ['dev'])
    assert.equal((qaFailed.metadata?.routing as any)?.assignedAgentId, dev.id)
  } finally {
    await memoryDb.close()
  }
})

test('ready_for_qa can route directly to qa_failed and preserve implementation routing', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Direct QA failure handoff task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })

    const qaFailed = service.updateTask({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
    const routing = qaFailed.metadata?.routing as Record<string, unknown>

    assert.equal(qaFailed.status, 'qa_failed')
    assert.deepEqual(qaFailed.metadata?.requiredRoles, ['dev'])
    assert.equal(qaFailed.metadata?.assignedAgentId, dev.id)
    assert.deepEqual(routing.requiredRoles, ['dev'])
    assert.equal(routing.assignedAgentId, dev.id)
    assert.equal(routing.implementationAssignedAgentId, dev.id)
  } finally {
    await memoryDb.close()
  }
})

test('changes_required preserves implementation routing when reviewer metadata replaces routing fields', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Reviewer metadata replacement task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: {
          assignedAgentId: dev.id,
          requiredRoles: ['dev']
        },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateAgentInstance({
      agentId: reviewer.id,
      metadata: {
        activityState: 'idle',
        sessionWatchdog: {
          taskId: task.id,
          taskTitle: task.title,
          status: 'stalled'
        }
      }
    })

    const changesRequired = service.updateTask({
      id: task.id,
      status: 'changes_required',
      actorAgentId: reviewer.id,
      metadata: {
        routing: {
          requiredRoles: ['reviewer']
        }
      }
    })
    const routing = changesRequired.metadata?.routing as Record<string, unknown>

    assert.deepEqual(changesRequired.metadata?.requiredRoles, ['dev'])
    assert.equal(changesRequired.metadata?.assignedAgentId, dev.id)
    assert.equal(changesRequired.metadata?.assignedDisplayName, dev.displayName)
    assert.deepEqual(routing.requiredRoles, ['dev'])
    assert.equal(routing.assignedAgentId, dev.id)
    assert.equal(routing.assignedDisplayName, dev.displayName)
    assert.equal(routing.implementationAssignedAgentId, dev.id)
    assert.equal(routing.implementationAssignedDisplayName, dev.displayName)
    assert.deepEqual(routing.implementationRequiredRoles, ['dev'])
    const reviewerAfter = service['getAgentInstanceById'](reviewer.id)
    assert.equal(reviewerAfter?.metadata?.activityState, 'idle')
    assert.equal(reviewerAfter?.metadata?.sessionWatchdog, null)
  } finally {
    await memoryDb.close()
  }
})

test('changes_required falls back to lastImplementerAgentId instead of the acting reviewer', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const rawDb = memoryDb.raw()
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Last implementer fallback task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    const reviewing = service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const reviewingMetadata = {
      ...reviewing.metadata,
      routing: {
        assignedAgentId: reviewer.id,
        requiredRoles: ['reviewer']
      }
    }
    rawDb.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(reviewingMetadata), task.id)

    const changesRequired = service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    const routing = changesRequired.metadata?.routing as Record<string, unknown>

    assert.deepEqual(changesRequired.metadata?.requiredRoles, ['dev'])
    assert.equal(changesRequired.metadata?.assignedAgentId, dev.id)
    assert.equal(routing.assignedAgentId, dev.id)
    assert.equal(routing.implementationAssignedAgentId, dev.id)
    assert.notEqual(changesRequired.metadata?.assignedAgentId, reviewer.id)
    assert.deepEqual(routing.requiredRoles, ['dev'])
  } finally {
    await memoryDb.close()
  }
})

test('task_update null clears implementation routing pins', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Clear routing pins task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: {
          assignedAgentId: dev.id,
          requiredRoles: ['dev']
        },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })

    const cleared = service.updateTask({
      id: task.id,
      actorAgentId: reviewer.id,
      metadata: {
        assignedAgentId: null,
        routing: {
          assignedAgentId: null,
          implementationAssignedAgentId: null
        }
      }
    })
    const routing = cleared.metadata?.routing as Record<string, unknown>

    assert.equal(cleared.status, 'changes_required')
    assert.deepEqual(cleared.metadata?.requiredRoles, ['dev'])
    assert.equal(cleared.metadata?.assignedAgentId, undefined)
    assert.equal(routing.assignedAgentId, undefined)
    assert.equal(routing.implementationAssignedAgentId, undefined)
    assert.deepEqual(routing.implementationRequiredRoles, ['dev'])
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing preserves explicit QA direct assignment on ready_for_qa', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Direct QA assignment task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    const readyForQa = service.updateTask({
      id: task.id,
      status: 'ready_for_qa',
      actorAgentId: reviewer.id,
      metadata: {
        assignedAgentId: qa.id,
        requiredRoles: ['qa'],
        routing: { assignedAgentId: qa.id, requiredRoles: ['qa'] }
      }
    })

    assert.deepEqual(readyForQa.metadata?.requiredRoles, ['qa'])
    assert.equal(readyForQa.metadata?.assignedAgentId, qa.id)
    assert.deepEqual((readyForQa.metadata?.routing as any)?.requiredRoles, ['qa'])
    assert.equal((readyForQa.metadata?.routing as any)?.assignedAgentId, qa.id)

    const qaBootstrap = await service.workspaceBootstrap(workspaceId, qa.id, { lite: true })
    assert.ok(qaBootstrap?.tasks?.assignedToMe?.some((entry) => entry.id === task.id))
  } finally {
    await memoryDb.close()
  }
})


test('status-stage routing preserves explicit reviewer and QA direct assignment without explicit requiredRoles', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Implicit compatible direct assignment task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: dev.id,
      metadata: { assignedAgentId: reviewer.id, requiredRoles: ['reviewer'] }
    })

    const reviewReady = service['getTaskById'](task.id)
    assert.equal(reviewReady?.metadata?.assignedAgentId, reviewer.id)
    assert.deepEqual(reviewReady?.metadata?.requiredRoles, ['reviewer'])
    assert.equal((reviewReady?.metadata?.routing as any)?.assignedAgentId, reviewer.id)

    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const readyForQa = service.updateTask({
      id: task.id,
      status: 'ready_for_qa',
      actorAgentId: reviewer.id,
      metadata: { assignedAgentId: qa.id, requiredRoles: ['qa'] }
    })

    assert.deepEqual(readyForQa.metadata?.requiredRoles, ['qa'])
    assert.equal(readyForQa.metadata?.assignedAgentId, qa.id)
    assert.equal((readyForQa.metadata?.routing as any)?.assignedAgentId, qa.id)

    const qaBootstrap = await service.workspaceBootstrap(workspaceId, qa.id, { lite: true })
    assert.ok(qaBootstrap?.tasks?.assignedToMe?.some((entry) => entry.id === task.id))
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing promotes nested-only stage assignment into top-level queues and idle report', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Nested-only stage assignment task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    const readyForReview = service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: dev.id,
      metadata: {
        routing: { assignedAgentId: reviewer.id, requiredRoles: ['dev'] }
      }
    })

    assert.deepEqual(readyForReview.metadata?.requiredRoles, ['reviewer'])
    assert.equal(readyForReview.metadata?.assignedAgentId, reviewer.id)
    assert.deepEqual((readyForReview.metadata?.routing as any)?.requiredRoles, ['reviewer'])
    assert.equal((readyForReview.metadata?.routing as any)?.assignedAgentId, reviewer.id)

    const reviewerBootstrap = await service.workspaceBootstrap(workspaceId, reviewer.id, { lite: true })
    assert.ok(reviewerBootstrap?.tasks?.assignedToMe?.some((entry) => entry.id === task.id))

    const reviewIdleReport = await service.workspaceIdleReport(workspaceId)
    assert.ok(reviewIdleReport.actionableTasks.ready_for_review.some((entry) => entry.id === task.id && entry.assignedAgentId === reviewer.id))

    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const readyForQa = service.updateTask({
      id: task.id,
      status: 'ready_for_qa',
      actorAgentId: reviewer.id,
      metadata: {
        routing: { assignedAgentId: qa.id, requiredRoles: ['reviewer'] }
      }
    })

    assert.deepEqual(readyForQa.metadata?.requiredRoles, ['qa'])
    assert.equal(readyForQa.metadata?.assignedAgentId, qa.id)
    assert.deepEqual((readyForQa.metadata?.routing as any)?.requiredRoles, ['qa'])
    assert.equal((readyForQa.metadata?.routing as any)?.assignedAgentId, qa.id)

    const qaBootstrap = await service.workspaceBootstrap(workspaceId, qa.id, { lite: true })
    assert.ok(qaBootstrap?.tasks?.assignedToMe?.some((entry) => entry.id === task.id))

    const qaIdleReport = await service.workspaceIdleReport(workspaceId)
    assert.ok(qaIdleReport.actionableTasks.ready_for_qa.some((entry) => entry.id === task.id && entry.assignedAgentId === qa.id))
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing rejects incompatible explicit QA direct assignment', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const reviewer2 = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: reviewer2.id, sessionId: `${reviewer2.id}-session` })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Incompatible QA assignment task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    assert.throws(
      () => service.updateTask({
        id: task.id,
        status: 'ready_for_qa',
        actorAgentId: reviewer.id,
        metadata: { assignedAgentId: reviewer2.id, requiredRoles: ['qa'] }
      }),
      /does not satisfy requiredRoles: qa/
    )
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing rejects incompatible explicit reviewer direct assignment', async () => {
  const { memoryDb, service, workspaceId, dev } = await setup()
  try {
    const qa2 = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['qa'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: qa2.id, sessionId: `${qa2.id}-session` })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Incompatible reviewer assignment task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })

    assert.throws(
      () => service.updateTask({
        id: task.id,
        status: 'ready_for_review',
        actorAgentId: dev.id,
        metadata: { assignedAgentId: qa2.id, requiredRoles: ['reviewer'] }
      }),
      /does not satisfy requiredRoles: reviewer/
    )
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing repairs drifted review and QA queues before claim validation', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const rawDb = memoryDb.raw()
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Drifted queue task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })

    rawDb.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        workspaceId,
        namespace: 'work',
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: {
          assignedAgentId: dev.id,
          requiredRoles: ['dev'],
          implementationAssignedAgentId: dev.id,
          implementationRequiredRoles: ['dev']
        },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }),
      task.id
    )

    const reviewInProgress = service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    assert.deepEqual(reviewInProgress.metadata?.requiredRoles, ['reviewer'])
    assert.equal(reviewInProgress.metadata?.assignedAgentId, reviewer.id)

    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    rawDb.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        workspaceId,
        namespace: 'work',
        assignedAgentId: reviewer.id,
        assignedDisplayName: reviewer.displayName,
        requiredRoles: ['reviewer'],
        routing: {
          assignedAgentId: reviewer.id,
          assignedDisplayName: reviewer.displayName,
          requiredRoles: ['reviewer'],
          implementationAssignedAgentId: dev.id,
          implementationRequiredRoles: ['dev']
        },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }),
      task.id
    )

    const qaInProgress = service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    assert.deepEqual(qaInProgress.metadata?.requiredRoles, ['qa'])
    assert.equal(qaInProgress.metadata?.assignedAgentId, qa.id)
    assert.equal(qaInProgress.metadata?.assignedDisplayName, qa.displayName)
    assert.equal((qaInProgress.metadata?.routing as any)?.assignedAgentId, qa.id)
    assert.equal((qaInProgress.metadata?.routing as any)?.assignedDisplayName, qa.displayName)
    assert.equal(qaInProgress.metadata?.lastQaDisplayName, qa.displayName)
    assert.equal(qaInProgress.metadata?.qaAssignedDisplayName, qa.displayName)
    assert.equal((qaInProgress.metadata?.routing as any)?.qaAssignedDisplayName, qa.displayName)
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing repairs same-status ready_for_review drift on metadata update', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const rawDb = memoryDb.raw()
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Same-status drifted review task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: { assignedAgentId: dev.id, requiredRoles: ['dev'] },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })

    rawDb.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        workspaceId,
        namespace: 'work',
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: { assignedAgentId: dev.id, requiredRoles: ['dev'] },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }),
      task.id
    )

    const repaired = service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: dev.id,
      metadata: { reviewNote: 'metadata-only repair pass' }
    })

    assert.deepEqual(repaired.metadata?.requiredRoles, ['reviewer'])
    assert.equal(repaired.metadata?.assignedAgentId, undefined)
    assert.deepEqual((repaired.metadata?.routing as any)?.requiredRoles, ['reviewer'])
    assert.equal((repaired.metadata?.routing as any)?.assignedAgentId, undefined)

    const reviewerBootstrap = await service.workspaceBootstrap(workspaceId, reviewer.id, { lite: true })
    assert.ok(reviewerBootstrap?.tasks?.readyForMyRoles?.reviewer?.some((entry) => entry.id === task.id))
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing hands qa_in_progress -> tested to the implementation lane', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Tested integration task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: { assignedAgentId: dev.id, requiredRoles: ['dev'] },
        acceptanceCriteria: ['done'],
        testPlan: ['verify'],
        evidence: { branch: 'feat/tested', commit: 'a'.repeat(40) }
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    service.addQaResult({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['verify'], candidateCommit: 'a'.repeat(40) })

    const tested = service.updateTask({ id: task.id, status: 'tested', actorAgentId: qa.id })

    assert.equal(tested.status, 'tested')
    assert.equal(tested.metadata?.assignedAgentId, dev.id, 'integration goes back to the implementer')
    assert.deepEqual(tested.metadata?.requiredRoles, ['dev'])
    assert.equal((tested.metadata?.routing as any)?.assignedAgentId, dev.id)
    assert.deepEqual((tested.metadata?.routing as any)?.requiredRoles, ['dev'])
    assert.equal((tested.metadata?.routing as any)?.implementationAssignedAgentId, dev.id)
    assert.deepEqual((tested.metadata?.routing as any)?.implementationRequiredRoles, ['dev'])
    assert.equal(tested.metadata?.lastQaAgentId, qa.id, 'QA attribution is kept like a done close')
    assert.equal((tested.metadata?.routing as any)?.qaAssignedAgentId, qa.id)

    const qaBootstrap = await service.workspaceBootstrap(workspaceId, qa.id, { lite: true })
    assert.equal(qaBootstrap?.tasks?.assignedToMe?.some((entry) => entry.id === task.id) ?? false, false)
    assert.equal(qaBootstrap?.tasks?.readyForMyRoles?.qa?.some((entry) => entry.id === task.id) ?? false, false)
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing clears active assignment on a non-Git qa_in_progress -> done', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Done cleanup task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: { assignedAgentId: dev.id, requiredRoles: ['dev'] },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    const lead = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['lead'] })
    service.updateTask({ id: task.id, actorAgentId: lead.id, metadata: { completionPolicy: 'non_git' } })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    const qaPass = service.addQaResult({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['verify'] })

    const done = service.updateTask({ id: task.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    assert.equal(done.metadata?.assignedAgentId, undefined)
    assert.equal(done.metadata?.requiredRoles, undefined)
    assert.equal((done.metadata?.routing as any)?.assignedAgentId, undefined)
    assert.equal((done.metadata?.routing as any)?.requiredRoles, undefined)
    assert.equal((done.metadata?.routing as any)?.implementationAssignedAgentId, dev.id)
    assert.deepEqual((done.metadata?.routing as any)?.implementationRequiredRoles, ['dev'])

    const qaBootstrap = await service.workspaceBootstrap(workspaceId, qa.id, { lite: true })
    assert.equal(qaBootstrap?.tasks?.assignedToMe?.some((entry) => entry.id === task.id) ?? false, false)
    assert.equal(qaBootstrap?.tasks?.readyForMyRoles?.qa?.some((entry) => entry.id === task.id) ?? false, false)
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing repairs drifted done assignment on metadata update', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const rawDb = memoryDb.raw()
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Drifted done task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    const lead = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['lead'] })
    service.updateTask({ id: task.id, actorAgentId: lead.id, metadata: { completionPolicy: 'non_git' } })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    const qaPass = service.addQaResult({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['verify'] })
    service.updateTask({ id: task.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    rawDb.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        workspaceId,
        namespace: 'work',
        assignedAgentId: qa.id,
        requiredRoles: ['qa'],
        routing: {
          assignedAgentId: qa.id,
          requiredRoles: ['qa'],
          implementationAssignedAgentId: dev.id,
          implementationRequiredRoles: ['dev']
        },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }),
      task.id
    )

    const repaired = service.updateTask({
      id: task.id,
      status: 'done',
      actorAgentId: qa.id,
      metadata: { closingNote: 'metadata-only repair' }
    })

    assert.equal(repaired.metadata?.assignedAgentId, undefined)
    assert.equal(repaired.metadata?.requiredRoles, undefined)
    assert.equal((repaired.metadata?.routing as any)?.assignedAgentId, undefined)
    assert.equal((repaired.metadata?.routing as any)?.requiredRoles, undefined)
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing repairs same-status ready_for_qa drift on metadata update', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const rawDb = memoryDb.raw()
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Same-status drifted QA task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        routing: { assignedAgentId: dev.id, requiredRoles: ['dev'] },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })

    rawDb.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        workspaceId,
        namespace: 'work',
        assignedAgentId: reviewer.id,
        requiredRoles: ['reviewer'],
        routing: { assignedAgentId: reviewer.id, requiredRoles: ['reviewer'] },
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }),
      task.id
    )

    const repaired = service.updateTask({
      id: task.id,
      status: 'ready_for_qa',
      actorAgentId: reviewer.id,
      metadata: { qaNote: 'metadata-only repair pass' }
    })

    assert.deepEqual(repaired.metadata?.requiredRoles, ['qa'])
    assert.equal(repaired.metadata?.assignedAgentId, undefined)
    assert.deepEqual((repaired.metadata?.routing as any)?.requiredRoles, ['qa'])
    assert.equal((repaired.metadata?.routing as any)?.assignedAgentId, undefined)

    const qaBootstrap = await service.workspaceBootstrap(workspaceId, qa.id, { lite: true })
    assert.ok(qaBootstrap?.tasks?.readyForMyRoles?.qa?.some((entry) => entry.id === task.id))
  } finally {
    await memoryDb.close()
  }
})

test('resubmission prefers the original reviewer when still live', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Reviewer-preference task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    const reviewing = service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    assert.equal(reviewing.metadata?.lastReviewerAgentId, reviewer.id, 'lastReviewerAgentId records the reviewer on entry to review_in_progress')
    assert.equal(reviewing.metadata?.lastReviewerDisplayName, reviewer.displayName)

    service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    const claimed = service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    assert.equal(claimed.metadata?.assignedAgentId, dev.id)
    assert.equal(claimed.metadata?.lastImplementerAgentId, dev.id)

    const resubmitted = service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    assert.equal(resubmitted.metadata?.assignedAgentId, reviewer.id,
      'ready_for_review prefers the original reviewer when they remain live')
    assert.equal((resubmitted.metadata?.routing as any)?.preferredReviewerAgentId, reviewer.id)
  } finally {
    await memoryDb.close()
  }
})

test('resubmission falls back to reviewer role-pull when original reviewer is expired', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Reviewer-expired task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })

    service.unregisterAgentInstance(reviewer.id, 'test_expire')

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    const resubmitted = service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })

    assert.equal(resubmitted.metadata?.assignedAgentId, undefined,
      'expired original reviewer must fall back to reviewer role-pull (no assignedAgentId)')
    assert.equal((resubmitted.metadata?.routing as any)?.assignedAgentId, undefined)
    assert.equal((resubmitted.metadata?.routing as any)?.preferredReviewerAgentId, undefined)
    assert.deepEqual(resubmitted.metadata?.requiredRoles, ['reviewer'])
    assert.equal(resubmitted.metadata?.lastReviewerAgentId, reviewer.id,
      'history field still records who originally reviewed, even after expiry')
  } finally {
    await memoryDb.close()
  }
})

test('resubmission prefers the original QA when still live', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    // The reviewer whose review failed QA may not review the correction (task 84423404).
    const correctionReviewer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: correctionReviewer.id, sessionId: `${correctionReviewer.id}-session` })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'QA-preference task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    const qaing = service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })

    assert.equal(qaing.metadata?.lastQaAgentId, qa.id)
    assert.equal(qaing.metadata?.lastQaDisplayName, qa.displayName)

    service.updateTask({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: correctionReviewer.id })
    const resubmittedQa = service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: correctionReviewer.id })

    assert.equal(resubmittedQa.metadata?.assignedAgentId, qa.id,
      'ready_for_qa prefers the original QA when still live')
    assert.equal((resubmittedQa.metadata?.routing as any)?.preferredQaAgentId, qa.id)
  } finally {
    await memoryDb.close()
  }
})

test('changes_required clears stale reviewer-era nested routing', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Nested-routing cleanup task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    const reviewing = service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    const reviewingRouting = reviewing.metadata?.routing as Record<string, unknown>
    assert.equal(reviewingRouting?.assignedAgentId, reviewer.id)
    assert.deepEqual(reviewingRouting?.requiredRoles, ['reviewer'])

    const changes = service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    const changesRouting = changes.metadata?.routing as Record<string, unknown>
    assert.equal(changesRouting?.assignedAgentId, dev.id, 'nested routing assigns back to implementer')
    assert.deepEqual(changesRouting?.requiredRoles, ['dev'])
    assert.equal(changesRouting?.claimedBy, undefined, 'stale claimedBy from review_in_progress is cleared')
    assert.equal(changesRouting?.claimedByStatus, undefined, 'stale claimedByStatus is cleared')

    const claimed = service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    const claimedRouting = claimed.metadata?.routing as Record<string, unknown>
    assert.equal(claimedRouting?.assignedAgentId, dev.id)
    assert.deepEqual(claimedRouting?.requiredRoles, ['dev'])
    assert.equal(claimedRouting?.claimedBy, undefined,
      'in_progress entry from changes_required clears any residual claimedBy')
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing repairs stranded QA tasks that were erroneously reset to ready by assignment recovery', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, qa } = await setup()
  try {
    const rawDb = memoryDb.raw()
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'QA stranded task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })

    rawDb.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('blocked', task.id)

    const lead = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['lead'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId: `${lead.id}-session` })

    const recoveredTask = service.updateTask({ id: task.id, status: 'ready', actorAgentId: lead.id })

    assert.equal(recoveredTask.status, 'ready_for_qa')
    assert.deepEqual(recoveredTask.metadata?.requiredRoles, ['qa'])

    const claimedTask = service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    assert.equal(claimedTask.status, 'qa_in_progress')
    assert.equal(claimedTask.metadata?.assignedAgentId, qa.id)
  } finally {
    await memoryDb.close()
  }
})

test('status-stage routing repairs stranded reviewer tasks that were erroneously reset to ready by assignment recovery', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const rawDb = memoryDb.raw()
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Reviewer stranded task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    rawDb.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('blocked', task.id)

    const lead = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['lead'] })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId: `${lead.id}-session` })

    const recoveredTask = service.updateTask({ id: task.id, status: 'ready', actorAgentId: lead.id })

    assert.equal(recoveredTask.status, 'ready_for_review')
    assert.deepEqual(recoveredTask.metadata?.requiredRoles, ['reviewer'])

    const claimedTask = service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    assert.equal(claimedTask.status, 'review_in_progress')
    assert.equal(claimedTask.metadata?.assignedAgentId, reviewer.id)
  } finally {
    await memoryDb.close()
  }
})

test('task_update rejects stale reviewer claim and leaves task ready for review', async () => {
  const { memoryDb, service, workspaceId, dev } = await setup()
  try {
    const staleReviewer = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['reviewer'],
      metadata: { displayName: 'cl-codorq-stale-reviewer' }
    })
    const currentReviewer = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['reviewer'],
      metadata: { displayName: 'cx-codorq-current-reviewer' }
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: currentReviewer.id,
      sessionId: `${currentReviewer.id}-session`
    })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Reviewer stale claim task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })

    await assert.rejects(
      service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: staleReviewer.id }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /not dispatchable/)
        assert.match(err.message, /no_current_channel_state/)
        assert.match(err.message, /Current dispatchable reviewer candidate\(s\)/)
        assert.match(err.message, new RegExp(currentReviewer.id))
        return true
      }
    )
    assert.equal(service['getTaskById'](task.id)?.status, 'ready_for_review')

    const claimed = await service.updateTaskAsync({
      id: task.id,
      status: 'review_in_progress',
      actorAgentId: currentReviewer.id
    })
    assert.equal(claimed.status, 'review_in_progress')
    assert.equal(claimed.metadata?.assignedAgentId, currentReviewer.id)
  } finally {
    await memoryDb.close()
  }
})

test('task_update rejects stale QA claim while current QA identity remains claimable', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const staleQa = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['qa'],
      metadata: { displayName: 'cl-codorq-runtime-487' }
    })
    const currentQa = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['qa'],
      metadata: { displayName: 'cl-codorq-runtime-485' }
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: currentQa.id,
      sessionId: `${currentQa.id}-session`
    })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Keyboard-first operator UI audit',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })

    await assert.rejects(
      service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: staleQa.id }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /not dispatchable/)
        assert.match(err.message, /no_current_channel_state/)
        assert.match(err.message, /Current dispatchable qa candidate\(s\)/)
        assert.match(err.message, new RegExp(currentQa.id))
        return true
      }
    )
    assert.equal(service['getTaskById'](task.id)?.status, 'ready_for_qa')

    const claimed = await service.updateTaskAsync({
      id: task.id,
      status: 'qa_in_progress',
      actorAgentId: currentQa.id
    })
    assert.equal(claimed.status, 'qa_in_progress')
    assert.equal(claimed.metadata?.assignedAgentId, currentQa.id)
  } finally {
    await memoryDb.close()
  }
})

test('task_update allows manual non-terminal QA claim without pane binding', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer } = await setup()
  try {
    const manualQa = await service.registerAgentInstance({
      workspaceId,
      family: 'human',
      roles: ['qa'],
      metadata: { terminalMode: 'manual', displayName: 'manual-qa' }
    })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Manual QA claim task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })

    const claimed = await service.updateTaskAsync({
      id: task.id,
      status: 'qa_in_progress',
      actorAgentId: manualQa.id
    })
    assert.equal(claimed.status, 'qa_in_progress')
    assert.equal(claimed.metadata?.assignedAgentId, manualQa.id)
  } finally {
    await memoryDb.close()
  }
})

// Task 1000ace2: the qa_in_progress branch is the only active-stage lane that prefers history over
// the caller when the status does not change. A lead reassigning live QA work therefore got an ok
// receipt naming the replacement, while metadata.assignedAgentId and workspace_my_work still
// reported the previous owner and the intended agent never received a claim.
async function qaReassignmentSetup() {
  const memoryDb = await createTestMemoryDb()
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const workspaceId = `ws-qa-reassign-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'QA reassignment', paths: ['/tmp/qa-reassign'] })
  const lead = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['lead'] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'] })
  const firstQa = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['qa'] })
  const secondQa = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['qa'] })
  for (const agent of [lead, dev, reviewer, firstQa, secondQa]) {
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
  }
  return { memoryDb, service, workspaceId, lead, dev, reviewer, firstQa, secondQa }
}

function taskInQaProgress(
  service: MemoryService,
  workspaceId: string,
  devId: string,
  reviewerId: string,
  qaId: string
) {
  const task = service.createTask({
    listId: `work::workspace-${workspaceId}`,
    title: 'Work that reaches active QA',
    status: 'ready',
    actorAgentId: devId,
    metadata: {
      workspaceId,
      assignedAgentId: devId,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['done'],
      testPlan: ['verify']
    }
  })
  service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: devId })
  service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: devId })
  service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewerId })
  service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewerId })
  service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qaId })
  return task
}

test('an active QA reassignment moves the owner to the replacement instead of the stale lastQa pin', async () => {
  const { memoryDb, service, workspaceId, lead, dev, reviewer, firstQa, secondQa } = await qaReassignmentSetup()
  try {
    const task = taskInQaProgress(service, workspaceId, dev.id, reviewer.id, firstQa.id)

    // The precondition that makes this a reassignment and not a fresh claim: QA history already
    // points at the agent being replaced, and the status does not change across the recovery.
    const before = service['getTaskById'](task.id)
    assert.equal(before?.status, 'qa_in_progress')
    assert.equal(before?.metadata?.lastQaAgentId, firstQa.id)
    assert.equal(before?.metadata?.assignedAgentId, firstQa.id)

    const recovered = service.updateTask({
      id: task.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: { enabled: true, reason: 'wrong owner holds active QA', replacementAgentId: secondQa.id }
    })

    assert.equal(recovered.status, 'qa_in_progress', 'the stage itself must not move')
    assert.equal(recovered.metadata?.assignmentRecoveredTo, secondQa.id)
    // The receipt and the actual owner must agree; disagreeing is the whole defect.
    assert.equal(recovered.metadata?.assignedAgentId, secondQa.id, 'the active owner must become the replacement')
    assert.equal((recovered.metadata?.routing as any)?.qaAssignedAgentId, secondQa.id)
    assert.equal(recovered.metadata?.assignedDisplayName, secondQa.displayName)

    // AC1 names workspace_my_work specifically: an owner that is only correct in metadata but not
    // in the queue would still leave the intended agent without a claim.
    const claimed = await service.workspaceMyWork(workspaceId, secondQa.id, 10, { cursor: 'full' })
    assert.ok(
      (claimed as any).myInProgress?.some((entry: any) => entry.id === task.id),
      'the replacement must actually see the task as its own in-progress work'
    )
    const previous = await service.workspaceMyWork(workspaceId, firstQa.id, 10, { cursor: 'full' })
    assert.ok(
      !(previous as any).myInProgress?.some((entry: any) => entry.id === task.id),
      'the replaced agent must no longer hold the task'
    )
  } finally {
    await memoryDb.close()
  }
})

test('a same-agent QA refresh keeps its active owner', async () => {
  const { memoryDb, service, workspaceId, dev, reviewer, firstQa } = await qaReassignmentSetup()
  try {
    const task = taskInQaProgress(service, workspaceId, dev.id, reviewer.id, firstQa.id)

    const refreshed = service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: firstQa.id })

    assert.equal(refreshed.metadata?.assignedAgentId, firstQa.id, 'a refresh must not unseat the sitting QA agent')
    assert.equal(refreshed.metadata?.lastQaAgentId, firstQa.id)
    assert.equal(refreshed.metadata?.assignedDisplayName, firstQa.displayName)
  } finally {
    await memoryDb.close()
  }
})

test('review-stage reassignment recovery is unaffected by the QA lane fix', async () => {
  const { memoryDb, service, workspaceId, lead, dev, reviewer } = await qaReassignmentSetup()
  try {
    const secondReviewer = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['reviewer'] })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: secondReviewer.id,
      sessionId: `${secondReviewer.id}-session`
    })

    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Work that reaches active review',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })

    const recovered = service.updateTask({
      id: task.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: { enabled: true, reason: 'wrong owner holds active review', replacementAgentId: secondReviewer.id }
    })

    assert.equal(recovered.status, 'review_in_progress')
    assert.equal(recovered.metadata?.assignedAgentId, secondReviewer.id)
    assert.equal(recovered.metadata?.lastReviewerAgentId, secondReviewer.id)
  } finally {
    await memoryDb.close()
  }
})
