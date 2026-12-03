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

test('Dispatcher service wiring: G9 pin stage cleanup and SoD visibility to reviewer', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dispatcher-wiring-test'
    await service.upsertWorkspace({ id: wsId, title: 'Dispatcher Wiring Test', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`

    // 1. Register a dev-only agent (family: claude) and a reviewer agent (family: codex)
    const devAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-dev-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: devAgent.id, sessionId: 'sess-dev-1' })

    const reviewerAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer'],
      sessionId: 'sess-rev-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewerAgent.id, sessionId: 'sess-rev-1' })

    // 2. Create a task pinned to the dev agent and transition it to ready_for_review
    const task = service.createTask({
      listId,
      title: 'Dispatcher stage-invalid pin test',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: devAgent.id,
        acceptanceCriteria: ['Must clear pin'],
        testPlan: ['Run typecheck']
      }
    })

    // Move to in_progress and then to ready_for_review normally
    await service.updateTaskAsync({
      id: task.id,
      status: 'in_progress',
      actorAgentId: devAgent.id
    })
    await service.updateTaskAsync({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: devAgent.id
    })

    // Now bypass API validators using raw SQLite DB access to inject the stage-invalid pin!
    db.raw().prepare(`UPDATE tasks SET metadata_json = ? WHERE id = ?`).run(
      JSON.stringify({
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: devAgent.id, // stage-invalid pin at ready_for_review
        acceptanceCriteria: ['Must clear pin'],
        testPlan: ['Run typecheck']
      }),
      task.id
    )

    // Assert that initially in db task has assignedAgentId = devAgent.id
    const initialTask = await service.getTaskByIdAsync(task.id)
    assert.equal(initialTask?.metadata?.assignedAgentId, devAgent.id, 'Task should start pinned to devAgent')

    // 3. Call workspaceMyWork for the reviewer agent
    // This clears the stage-invalid pin and makes the task visible to the reviewer.
    const reviewerWork = await service.workspaceMyWork(wsId, reviewerAgent.id, 20, { detail: 'full' })
    assert.equal(reviewerWork.ok, true)
    if (!reviewerWork.ok) throw new Error('workspaceMyWork failed')

    // Verify task is now in readyForMyRoles['reviewer']
    const readyReviewers = reviewerWork.readyForMyRoles['reviewer'] || []
    const foundTask = readyReviewers.find(t => t.id === task.id)
    assert.ok(foundTask, 'Task should be visible to reviewer in readyForMyRoles after pin is cleared')

    // The next dispatcher pass evaluates the newly unassigned task.
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    const updatedTask = await service.getTaskByIdAsync(task.id)
    assert.equal(updatedTask?.metadata?.assignedAgentId, undefined, 'assignedAgentId should be cleared')
    const events = await service.listTaskEventsForTaskAsync(task.id)
    assert.ok(events.some(event => event.eventType === 'task_updated' &&
      (event.payload?.scheduler as { reason?: string } | undefined)?.reason === 'invalid_assignment_for_stage'),
    'stage-invalid pin cleanup must be preserved in durable task history')
    const decision = updatedTask?.metadata?.dispatchDecision as {
      outcome?: string; reasonCode?: string; notes?: string
    } | undefined
    assert.equal(decision?.outcome, 'no_eligible_agent', JSON.stringify(decision))
    assert.equal(decision?.reasonCode, 'mixed_refusals')
    assert.ok(decision?.notes, 'current routing must explain each constituent refusal')
    assert.deepEqual(decision.notes.replace('No eligible agent for this task. ', '').split('; ').sort(),
      [`${devAgent.id}: role_mismatch`, `${reviewerAgent.id}: no_live_terminal_binding`].sort(), 'current routing describes these agents independently of prior cleanup')

    // 4. Verify SoD blocks the dev agent (family: claude) from seeing it as a reviewer
    // Since the implementer family is resolved to the dev agent's family (claude),
    // any reviewer of family 'claude' should be blocked by SoD (G7)
    const devReviewerAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId: 'sess-dev-rev-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: devReviewerAgent.id, sessionId: 'sess-dev-rev-1' })

    const devReviewerWork = await service.workspaceMyWork(wsId, devReviewerAgent.id, 20, { detail: 'full' })
    assert.equal(devReviewerWork.ok, true)
    if (!devReviewerWork.ok) throw new Error('workspaceMyWork failed')

    const devReadyReviewers = devReviewerWork.readyForMyRoles['reviewer'] || []
    const foundByDevReviewer = devReadyReviewers.find(t => t.id === task.id)
    assert.equal(foundByDevReviewer, undefined, 'SoD should block same-family reviewer from seeing the task')

  } finally {
    await db.close()
  }
})

test('Dispatcher service wiring: G9 pin stage cleanup and SoD visibility to QA agent at ready_for_qa', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dispatcher-wiring-qa-test'
    await service.upsertWorkspace({ id: wsId, title: 'Dispatcher Wiring QA Test', paths: [`/tmp/${wsId}`] })
    const listId = `work::workspace-${wsId}`

    // 1. Register agents
    const devAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'qa'],
      sessionId: 'sess-dev-qa-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: devAgent.id, sessionId: 'sess-dev-qa-1' })

    const reviewerAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer'],
      sessionId: 'sess-rev-qa-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewerAgent.id, sessionId: 'sess-rev-qa-1' })

    const qaAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'sess-qa-1'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: qaAgent.id, sessionId: 'sess-qa-1' })

    // 2. Create a task pinned to devAgent and transition it through to ready_for_qa
    const task = service.createTask({
      listId,
      title: 'Dispatcher QA stage-invalid pin test',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: devAgent.id,
        acceptanceCriteria: ['Must clear pin at QA stage'],
        testPlan: ['Run typecheck']
      }
    })

    // Transition: ready -> in_progress -> ready_for_review -> review_in_progress -> ready_for_qa
    await service.updateTaskAsync({
      id: task.id,
      status: 'in_progress',
      actorAgentId: devAgent.id
    })
    await service.updateTaskAsync({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: devAgent.id
    })
    await service.updateTaskAsync({
      id: task.id,
      status: 'review_in_progress',
      actorAgentId: reviewerAgent.id
    })
    await service.updateTaskAsync({
      id: task.id,
      status: 'ready_for_qa',
      actorAgentId: reviewerAgent.id
    })

    // Now bypass API validators using raw SQLite DB access to inject the stage-invalid pin pointing to reviewerAgent!
    db.raw().prepare(`UPDATE tasks SET metadata_json = ? WHERE id = ?`).run(
      JSON.stringify({
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: reviewerAgent.id, // stage-invalid pin at ready_for_qa
        // Preserve modern stage actors; execution.history is not routing provenance.
        lastImplementerAgentId: devAgent.id,
        lastReviewerAgentId: reviewerAgent.id,
        acceptanceCriteria: ['Must clear pin at QA stage'],
        testPlan: ['Run typecheck'],
        execution: {
          history: [
            { from: 'ready', to: 'in_progress', actorAgentId: devAgent.id, actorFamily: 'claude' },
            { from: 'in_progress', to: 'ready_for_review', actorAgentId: devAgent.id, actorFamily: 'claude' },
            { from: 'ready_for_review', to: 'review_in_progress', actorAgentId: reviewerAgent.id, actorFamily: 'codex' },
            { from: 'review_in_progress', to: 'ready_for_qa', actorAgentId: reviewerAgent.id, actorFamily: 'codex' }
          ]
        }
      }),
      task.id
    )

    // Assert initially task has reviewerAgent pin in metadata
    const initialTask = await service.getTaskByIdAsync(task.id)
    assert.equal(initialTask?.metadata?.assignedAgentId, reviewerAgent.id, 'Task should start pinned to reviewerAgent')

    // 3. Call workspaceMyWork for the QA agent
    const qaWork = await service.workspaceMyWork(wsId, qaAgent.id, 20, { detail: 'full' })
    assert.equal(qaWork.ok, true)
    if (!qaWork.ok) throw new Error('workspaceMyWork failed')

    // Verify task is now in readyForMyRoles['qa']
    const readyQas = qaWork.readyForMyRoles['qa'] || []
    const foundTask = readyQas.find(t => t.id === task.id)
    assert.ok(foundTask, 'Task should be visible to QA agent in readyForMyRoles after pin is cleared')

    // The next dispatcher pass evaluates the newly unassigned task.
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    const updatedTask = await service.getTaskByIdAsync(task.id)
    assert.equal(updatedTask?.metadata?.assignedAgentId, undefined, 'assignedAgentId should be cleared')
    const events = await service.listTaskEventsForTaskAsync(task.id)
    assert.ok(events.some(event => event.eventType === 'task_updated' &&
      (event.payload?.scheduler as { reason?: string } | undefined)?.reason === 'invalid_assignment_for_stage'),
    'stage-invalid pin cleanup must be preserved in durable task history')
    const decision = updatedTask?.metadata?.dispatchDecision as {
      outcome?: string; reasonCode?: string; notes?: string
    } | undefined
    assert.equal(decision?.outcome, 'no_eligible_agent', JSON.stringify(decision))
    assert.equal(decision?.reasonCode, 'mixed_refusals')
    assert.ok(decision?.notes, 'current routing must explain each constituent refusal')
    assert.deepEqual(decision.notes.replace('No eligible agent for this task. ', '').split('; ').sort(),
      [`${devAgent.id}: separation_of_duties`, `${reviewerAgent.id}: role_mismatch`, `${qaAgent.id}: no_live_terminal_binding`].sort(), 'current routing describes these agents independently of prior cleanup')

    // 4. Verify agent-level SoD blocks the exact implementer, while distinct
    // same-family QA agents remain eligible.
    const devWork = await service.workspaceMyWork(wsId, devAgent.id, 20, { detail: 'full' })
    assert.equal(devWork.ok, true)
    const foundByDev = devWork.ok ? (devWork.readyForMyRoles['qa'] || []).find(t => t.id === task.id) : undefined
    assert.equal(foundByDev, undefined, 'SoD should block the implementing agent from QAing the task')

    const devQaAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['qa'],
      sessionId: 'sess-dev-qa-2'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: devQaAgent.id, sessionId: 'sess-dev-qa-2' })

    const reviewerQaAgent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['qa'],
      sessionId: 'sess-rev-qa-2'
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewerQaAgent.id, sessionId: 'sess-rev-qa-2' })

    const devQaWork = await service.workspaceMyWork(wsId, devQaAgent.id, 20, { detail: 'full' })
    assert.equal(devQaWork.ok, true)
    const devReadyQas = devQaWork.readyForMyRoles['qa'] || []
    const foundByDevQa = devReadyQas.find(t => t.id === task.id)
    assert.ok(foundByDevQa, 'agent-level SoD should allow distinct same-family QA for the task')

    const reviewerQaWork = await service.workspaceMyWork(wsId, reviewerQaAgent.id, 20, { detail: 'full' })
    assert.equal(reviewerQaWork.ok, true)
    const reviewerReadyQas = reviewerQaWork.readyForMyRoles['qa'] || []
    const foundByReviewerQa = reviewerReadyQas.find(t => t.id === task.id)
    assert.ok(foundByReviewerQa, 'agent-level SoD should allow distinct same-family reviewer-side QA for the task')

  } finally {
    await db.close()
  }
})
