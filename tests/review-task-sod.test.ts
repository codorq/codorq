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

async function newSodFixture() {
  const memoryDb = await createTestMemoryDb()
  const service = new MemoryService(memoryDb, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const rawDb = memoryDb.raw()
  const workspaceId = 'ws-review-sod'
  const now = new Date().toISOString()
  rawDb.prepare(`
    INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(workspaceId, 'Review SoD Workspace', 'work', 'agent-lead', 'locked', now, now)
  const reg = (id: string, roles: string[]) => {
    rawDb.prepare(`
      INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, workspaceId, 'antigravity', id, JSON.stringify(roles), 'active', now, now)
  }
  reg('agent-implementer', ['dev', 'reviewer', 'qa'])
  reg('agent-reviewer', ['reviewer'])
  reg('agent-lead', ['lead'])
  return { memoryDb, service, workspaceId }
}

test('reviewer distinct from metadata.implementerAgentId can claim and route a review-packaged task', async () => {
  const { memoryDb, service, workspaceId } = await newSodFixture()
  try {
    const taskId = 'review-task-1'
    service.createTask({
      id: taskId,
      listId: `work::workspace-${workspaceId}`,
      title: 'Review: payload diet commits',
      status: 'ready',
      actorAgentId: 'agent-lead',
      metadata: {
        workspaceId,
        assignedAgentId: 'agent-reviewer',
        implementerAgentId: 'agent-implementer',
        requiredRoles: ['reviewer'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: 'agent-reviewer' })
    const claimed = service.getTaskDetail(taskId)
    assert.equal(
      claimed?.metadata?.lastImplementerAgentId,
      'agent-implementer',
      'reviewer claim must not overwrite SoD implementer attribution on a review-packaged task'
    )

    // The reviewer's verdict route must not be rejected as implementer-review
    // or self-approval anywhere along the review lane.
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: 'agent-reviewer' })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: 'agent-reviewer' })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: 'agent-reviewer' })
    assert.equal(service.getTaskDetail(taskId)?.status, 'ready_for_qa')

    // The recorded implementer still cannot QA their own implementation.
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: 'agent-implementer' })
    }, /cannot perform QA on their own implementation/)
  } finally {
    await memoryDb.close()
  }
})

test('implementer still cannot self-approve their own implementation task', async () => {
  const { memoryDb, service, workspaceId } = await newSodFixture()
  try {
    const taskId = 'impl-task-1'
    service.createTask({
      id: taskId,
      listId: `work::workspace-${workspaceId}`,
      title: 'Implementation task',
      status: 'ready',
      actorAgentId: 'agent-implementer',
      metadata: {
        workspaceId,
        assignedAgentId: 'agent-implementer',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: 'agent-implementer' })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: 'agent-implementer' })
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: 'agent-implementer' })
    }, /cannot self-approve their own work|cannot review their own implementation/)
  } finally {
    await memoryDb.close()
  }
})
