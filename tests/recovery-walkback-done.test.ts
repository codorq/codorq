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

test('distinguishes control-plane recovery transitions from actual reviewer and implementer participation', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled
    })

    const rawDb = memoryDb.raw()

    const workspaceId = 'ws-recovery-test'
    const devId = 'agent-dev'
    const reviewerId = 'agent-reviewer'
    const qaId = 'agent-qa'
    const leadId = 'agent-lead'
    
    // Setup workspace
    rawDb.prepare(`
      INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(workspaceId, 'Recovery Test Workspace', 'work', leadId, 'locked', new Date().toISOString(), new Date().toISOString())

    // Register agents
    const reg = (id: string, roles: string[]) => {
      const now = new Date().toISOString()
      rawDb.prepare(`
        INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, workspaceId, 'antigravity', id, JSON.stringify(roles), 'active', now, now)
    }

    reg(devId, ['dev'])
    reg(reviewerId, ['reviewer'])
    // Register the QA agent with both reviewer and qa roles so they can perform the recovery write (moving task to ready_for_qa)
    reg(qaId, ['reviewer', 'qa'])
    reg(leadId, ['lead'])

    const taskId = 'task-recovery'
    service.createTask({
      id: taskId,
      listId: `work::workspace-${workspaceId}`,
      title: 'Recovery Test Task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    service.updateTask({ id: taskId, actorAgentId: leadId, metadata: { completionPolicy: 'non_git' } })

    // Step 1: Implementation
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })

    // Step 2: Review (Reviewer claims and approves review)
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })

    // Step 3: Drift or walkback to blocked
    // For example, the QA agent transitions to qa_in_progress, then qa_failed, then blocked because of environment issues
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })
    service.updateTask({ id: taskId, status: 'qa_failed', actorAgentId: qaId })
    service.updateTask({ id: taskId, status: 'blocked', actorAgentId: qaId })
    const beforeRecovery = service['getTaskById'](taskId)!

    // Step 4: Recovery Walkback
    // QA agent performs a recovery walkback to restore the task to ready_for_qa (requested status ready will trigger repairStatusStageDrift)
    service.updateTask({ id: taskId, status: 'ready', actorAgentId: qaId })
    const recovered = service['getTaskById'](taskId)!
    assert.equal(recovered.status, 'ready_for_qa')
    assert.equal(recovered.metadata?.lastReviewerAgentId, beforeRecovery.metadata?.lastReviewerAgentId)
    assert.deepEqual(recovered.metadata?.reviewedCandidate, beforeRecovery.metadata?.reviewedCandidate)
    assert.deepEqual((recovered.metadata?.routing as any)?.qaFailureCorrection, (beforeRecovery.metadata?.routing as any)?.qaFailureCorrection)

    // Step 5: QA claims and completes task
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })
    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: qaId, outcome: 'pass', executedChecks: ['TP1'] })

    // Transitioning to 'done' should succeed without an SoD error because agent-qa
    // was not the reviewer or the implementer, despite being the actor of the last
    // status change event during recovery.
    service.updateTask({ id: taskId, status: 'done', actorAgentId: qaId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    // Verify task is successfully done
    const task = service['getTaskById'](taskId)
    assert.equal(task?.status, 'done')

  } finally {
    await memoryDb.close()
  }
})

test('keeps SoD protections intact for self-review, self-QA, and implementer-as-QA under recovery conditions', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled
    })

    const rawDb = memoryDb.raw()

    const workspaceId = 'ws-sod-test'
    const devId = 'agent-dev'
    const reviewerId = 'agent-reviewer'
    const qaId = 'agent-qa'
    const leadId = 'agent-lead'
    
    // Setup workspace
    rawDb.prepare(`
      INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(workspaceId, 'SoD Test Workspace', 'work', leadId, 'locked', new Date().toISOString(), new Date().toISOString())

    // Register agents with multiple roles to simulate SoD conflicts
    const reg = (id: string, roles: string[]) => {
      const now = new Date().toISOString()
      rawDb.prepare(`
        INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, workspaceId, 'antigravity', id, JSON.stringify(roles), 'active', now, now)
    }

    reg(devId, ['dev', 'reviewer', 'qa'])
    reg(reviewerId, ['dev', 'reviewer', 'qa'])
    reg(qaId, ['qa'])
    reg(leadId, ['lead'])
    const correctionReviewerId = 'agent-reviewer-2'
    reg(correctionReviewerId, ['reviewer'])

    const taskId = 'task-sod'
    service.createTask({
      id: taskId,
      listId: `work::workspace-${workspaceId}`,
      title: 'SoD Test Task',
      status: 'ready',
      actorAgentId: devId,
      metadata: {
        workspaceId,
        assignedAgentId: devId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })

    // 1. Dev implements
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })

    // Self-review check: dev cannot approve their own review
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: devId })
    }, /cannot review their own implementation/)

    // Reviewer approves instead
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })

    // Self-QA check: reviewer (even with QA role) cannot QA their own review
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: reviewerId })
    }, /cannot self-QA a review they performed/)

    // Abort QA (distinct QA agent performs this)
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })
    service.updateTask({ id: taskId, status: 'qa_failed', actorAgentId: qaId })

    // Re-implement
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })

    // The reviewer who passed the version that failed QA cannot review its correction (task 84423404)
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    }, /failed QA and cannot review its correction/)

    // A distinct reviewer approves the correction
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: correctionReviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: correctionReviewerId })

    // Implementer-as-QA check: dev (who implemented) cannot QA to done or qa_in_progress
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: devId })
    }, /cannot perform QA on their own implementation/)

  } finally {
    await memoryDb.close()
  }
})

test('allows QA completion of tasks with no distinct implementation history', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled
    })

    const rawDb = memoryDb.raw()

    const workspaceId = 'ws-no-impl-test'
    const qaId = 'agent-qa'
    const leadId = 'agent-lead'
    
    // Setup workspace
    rawDb.prepare(`
      INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(workspaceId, 'No Impl Test Workspace', 'work', leadId, 'locked', new Date().toISOString(), new Date().toISOString())

    // Register agents
    const reg = (id: string, roles: string[]) => {
      const now = new Date().toISOString()
      rawDb.prepare(`
        INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, workspaceId, 'antigravity', id, JSON.stringify(roles), 'active', now, now)
    }

    reg(qaId, ['qa'])
    reg(leadId, ['lead'])

    const taskId = 'task-no-impl'
    // Create a task that has requiredRoles = ['qa'] and starts at ready_for_qa (or ready but bypassed implementation)
    service.createTask({
      id: taskId,
      listId: `work::workspace-${workspaceId}`,
      title: 'Bypassed Implementation Task',
      status: 'ready',
      actorAgentId: leadId,
      metadata: {
        workspaceId,
        requiredRoles: ['qa'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1'],
        completionPolicy: 'non_git'
      }
    })

    // Auto-repairs ready -> ready_for_qa
    service.updateTask({ id: taskId, status: 'ready', actorAgentId: leadId })

    // QA agent claims qa_in_progress
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })

    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: qaId, outcome: 'pass', executedChecks: ['TP1'] })

    // QA agent completes to done. This should succeed because there is no implementer.
    service.updateTask({ id: taskId, status: 'done', actorAgentId: qaId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const task = service['getTaskById'](taskId)
    assert.equal(task?.status, 'done')

  } finally {
    await memoryDb.close()
  }
})
