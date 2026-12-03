import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  isReviewRecoveryTransition,
  getInvalidTaskTransitionMessage
} from '../src/tasks/status.js'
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

// --- Unit: pure transition model ---

test('isReviewRecoveryTransition allows blocked/ready -> ready_for_review only with lead recovery + handoff evidence', () => {
  const ctx = { isLeadRecovery: true, hasImplementationHandoffEvidence: true }
  assert.equal(isReviewRecoveryTransition('blocked', 'ready_for_review', ctx), true)
  assert.equal(isReviewRecoveryTransition('ready', 'ready_for_review', ctx), true)
})

test('isReviewRecoveryTransition rejects when evidence or lead recovery is missing', () => {
  assert.equal(
    isReviewRecoveryTransition('ready', 'ready_for_review', { isLeadRecovery: true, hasImplementationHandoffEvidence: false }),
    false
  )
  assert.equal(
    isReviewRecoveryTransition('ready', 'ready_for_review', { isLeadRecovery: false, hasImplementationHandoffEvidence: true }),
    false
  )
})

test('isReviewRecoveryTransition only covers the review target from ready/blocked', () => {
  const ctx = { isLeadRecovery: true, hasImplementationHandoffEvidence: true }
  assert.equal(isReviewRecoveryTransition('ready', 'ready_for_qa', ctx), false)
  assert.equal(isReviewRecoveryTransition('in_progress', 'ready_for_review', ctx), false)
})

test('invalid ready/blocked -> ready_for_review message explains the recovery/handoff requirement', () => {
  const msg = getInvalidTaskTransitionMessage('ready', 'ready_for_review')
  assert.match(msg, /lead/i)
  assert.match(msg, /handoff|reviewInstructions/i)
})

// --- Integration: enforced through service.updateTask ---

async function setup() {
  const memoryDb = await createTestMemoryDb()
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const workspaceId = `ws-review-recovery-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'Review Recovery', paths: ['/tmp/review-recovery'] })
  const lead = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['lead'], claimLeadIfMissing: true })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['reviewer'] })
  return { memoryDb, service, workspaceId, lead, dev, reviewer }
}

function completedHandoffMetadata(workspaceId: string, devId: string) {
  return {
    workspaceId,
    requiredRoles: ['reviewer'],
    acceptanceCriteria: ['done'],
    testPlan: ['verify'],
    reviewInstructions: 'Review the completed implementation handoff.',
    handoff: {
      completedAt: '2026-07-03T10:00:00.000Z',
      summary: 'Implementation complete',
      changedFiles: ['src/x.ts']
    },
    routing: { implementationAssignedAgentId: devId, implementationRequiredRoles: ['dev'] }
  }
}

test('lead recovery releases a blocked completed-handoff task straight to ready_for_review', async () => {
  const { memoryDb, service, workspaceId, lead, dev, reviewer } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Completed handoff stuck in blocked',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: completedHandoffMetadata(workspaceId, dev.id)
    })
    service.updateTask({ id: task.id, status: 'blocked', actorAgentId: dev.id })

    const recovered = service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: lead.id })
    assert.equal(recovered.status, 'ready_for_review')
    // AC3: lands in the reviewer lane, not generic ready role-pull.
    assert.deepEqual(recovered.metadata?.requiredRoles, ['reviewer'])

    const reviewerBootstrap = await service.workspaceBootstrap(workspaceId, reviewer.id, { lite: true })
    assert.ok(
      reviewerBootstrap?.tasks?.readyForMyRoles?.reviewer?.some((entry) => entry.id === task.id),
      'recovered task must appear in the reviewer ready-for-review lane'
    )
  } finally {
    await memoryDb.close()
  }
})

test('a plain ready task with no handoff evidence cannot skip into ready_for_review', async () => {
  const { memoryDb, service, workspaceId, lead, dev } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Plain ready implementation task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    assert.throws(
      () => service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: lead.id }),
      /ready -> ready_for_review/
    )
  } finally {
    await memoryDb.close()
  }
})

test('a non-lead actor cannot use the review-recovery path even with handoff evidence', async () => {
  const { memoryDb, service, workspaceId, dev } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Completed handoff, non-lead actor',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: completedHandoffMetadata(workspaceId, dev.id)
    })
    service.updateTask({ id: task.id, status: 'blocked', actorAgentId: dev.id })
    assert.throws(
      () => service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id }),
      /blocked -> ready_for_review/
    )
  } finally {
    await memoryDb.close()
  }
})
