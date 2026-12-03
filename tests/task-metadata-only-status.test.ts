process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { detectStatusStageDrift, repairStatusStageDrift } from '../src/core/task-stage-routing.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled
  })
  const workspaceId = `ws-drift-${Math.random().toString(36).slice(2)}`
  service.upsertWorkspace({ id: workspaceId, title: 'Stage drift', paths: ['/tmp/stage-drift'] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['reviewer'] })
  for (const agent of [dev, reviewer]) {
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
  }
  return { db, service, workspaceId, listId: `work::workspace-${workspaceId}`, dev, reviewer }
}

/**
 * The leftover markers a finished review/QA cycle leaves behind. Before this fix these
 * were enough to make ANY metadata-only write re-route the task, because the update path
 * synthesised `requestedStatus = current.status` and that synthetic `ready` looked exactly
 * like an operator explicitly asking to reset the task to `ready`.
 */
function readyWithReviewerDrift(workspaceId: string): Record<string, unknown> {
  return {
    workspaceId,
    requiredRoles: ['dev'],
    lastReviewerAgentId: 'codex-stale-reviewer',
    acceptanceCriteria: ['stay put'],
    testPlan: ['prove it stays put']
  }
}

function readyWithQaDrift(workspaceId: string): Record<string, unknown> {
  return {
    workspaceId,
    requiredRoles: ['dev'],
    lastQaAgentId: 'ag-stale-qa',
    acceptanceCriteria: ['stay put'],
    testPlan: ['prove it stays put']
  }
}

test('metadata-only write on a ready task with reviewer drift markers preserves ready', async () => {
  const { db, service, workspaceId, listId, dev } = await setup()
  try {
    const task = service.createTask({ listId, title: 'Reviewer drift', status: 'ready', metadata: readyWithReviewerDrift(workspaceId) })
    assert.equal(task.status, 'ready')

    const updated = await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: { operatorNote: 'unrelated note' } })

    assert.equal(updated.status, 'ready', 'a metadata-only write must not re-route the task into review')
    assert.equal(updated.metadata?.operatorNote, 'unrelated note')
  } finally { db.close() }
})

test('metadata-only write on a ready task with QA drift markers preserves ready', async () => {
  const { db, service, workspaceId, listId, dev } = await setup()
  try {
    const task = service.createTask({ listId, title: 'QA drift', status: 'ready', metadata: readyWithQaDrift(workspaceId) })

    const updated = await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: { operatorNote: 'still unrelated' } })

    assert.equal(updated.status, 'ready', 'a metadata-only write must not re-route the task into QA')
  } finally { db.close() }
})

test('a metadata-only write does not attribute a stage transition to the caller', async () => {
  const { db, service, workspaceId, listId, dev } = await setup()
  try {
    const task = service.createTask({ listId, title: 'No attribution', status: 'ready', metadata: readyWithReviewerDrift(workspaceId) })
    const updated = await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: { operatorNote: 'note' } })

    const execution = updated.metadata?.execution as Record<string, unknown> | undefined
    const lastTransition = execution?.lastTransition as Record<string, unknown> | undefined
    assert.ok(
      !lastTransition || lastTransition.to === 'ready',
      `metadata-only write recorded a transition to ${String(lastTransition?.to)}`
    )
  } finally { db.close() }
})

test('an explicitly requested invalid transition is still refused from a drifted ready task', async () => {
  const { db, service, workspaceId, listId, reviewer } = await setup()
  try {
    const task = service.createTask({ listId, title: 'Explicit invalid', status: 'ready', metadata: readyWithReviewerDrift(workspaceId) })

    await assert.rejects(
      () => service.updateTaskAsync({ id: task.id, actorAgentId: reviewer.id, status: 'ready_for_qa' }),
      /Invalid task status transition/,
      'ready -> ready_for_qa must fail the validator instead of being waved through as a drift repair'
    )
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'ready')
  } finally { db.close() }
})

test('a legitimate explicit transition from a drifted ready task still works', async () => {
  const { db, service, workspaceId, listId, dev } = await setup()
  try {
    const task = service.createTask({ listId, title: 'Legit transition', status: 'ready', metadata: readyWithReviewerDrift(workspaceId) })

    const updated = await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, status: 'in_progress', assignedAgentId: dev.id })
    assert.equal(updated.status, 'in_progress')
  } finally { db.close() }
})

test('metadata-only writes preserve in_progress and the certifying stages', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup()
  try {
    const task = service.createTask({ listId, title: 'Stage preservation', status: 'ready', metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['t'] } })
    await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, status: 'in_progress', assignedAgentId: dev.id })

    const afterMetaWrite = await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: { note: 'progress ping' } })
    assert.equal(afterMetaWrite.status, 'in_progress')

    await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, status: 'ready_for_review' })
    await service.updateTaskAsync({ id: task.id, actorAgentId: reviewer.id, status: 'review_in_progress', assignedAgentId: reviewer.id })
    const duringReview = await service.updateTaskAsync({ id: task.id, actorAgentId: reviewer.id, metadata: { note: 'review ping' } })
    assert.equal(duringReview.status, 'review_in_progress', 'a review heartbeat must not move the task')
  } finally { db.close() }
})

test('drift stays observable without changing state', () => {
  const drifted = detectStatusStageDrift('ready', {
    requiredRoles: ['reviewer'],
    lastReviewerAgentId: 'codex-stale-reviewer'
  })
  assert.equal(drifted?.suggestedStatus, 'ready_for_review')

  const qaDrift = detectStatusStageDrift('blocked', { requiredRoles: ['qa'] })
  assert.equal(qaDrift?.suggestedStatus, 'ready_for_qa')

  assert.equal(detectStatusStageDrift('ready', { requiredRoles: ['dev'] }), null)
  assert.equal(detectStatusStageDrift('in_progress', { requiredRoles: ['reviewer'] }), null,
    'drift detection only applies to the parked ready/blocked lanes')
})

test('the explicit recovery repair still routes a drifted lane when deliberately invoked', () => {
  assert.equal(
    repairStatusStageDrift('blocked', 'ready', { requiredRoles: ['qa'] }),
    'ready_for_qa',
    'the stale-blocked recovery sweep is the authorized caller and must keep working'
  )
  assert.equal(repairStatusStageDrift('blocked', 'ready', { requiredRoles: ['dev'] }), 'ready')
})
