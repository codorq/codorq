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

test('enforces role-separated review and QA transitions', async () => {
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

  const workspaceId = 'ws-test'
  const devId = 'agent-dev'
  const reviewerId = 'agent-reviewer'
  const multiId = 'agent-multi'
  const leadId = 'agent-lead'
  
  // Setup workspace
  rawDb.prepare(`
    INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(workspaceId, 'Test Workspace', 'work', leadId, 'locked', new Date().toISOString(), new Date().toISOString())

  // Helper to register agent
  const reg = (id: string, roles: string[]) => {
    const now = new Date().toISOString()
    rawDb.prepare(`
      INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, workspaceId, 'antigravity', id, JSON.stringify(roles), 'active', now, now)
  }

  reg(devId, ['dev'])
  reg(reviewerId, ['reviewer'])
  reg(multiId, ['dev', 'reviewer', 'qa'])
  reg(leadId, ['lead'])

  const taskId = 'task-1'
  service.createTask({
    id: taskId, listId: `work::workspace-${workspaceId}`, title: 'Task 1', status: 'ready', actorAgentId: devId,
    metadata: { workspaceId, assignedAgentId: devId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })

  // 1. Dev moves to ready_for_review
  service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
  service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })

  // 2. Dev (no reviewer role) cannot move to review_in_progress
  assert.throws(() => {
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: devId })
  }, /requires 'reviewer' or 'lead' role|does not satisfy requiredRoles: reviewer/)

  // 2b. Verify lead alert was sent to instructions channel
  const topic = `workspace/${workspaceId}/instructions`
  const instructions = service.listChannelHistory(topic)
  const alert = instructions.find(m => m.metadata?.kind === 'workflow_alert')
  assert.ok(alert, 'Workflow alert should be sent to instructions channel')
  assert.equal(alert.metadata?.taskId, taskId)
  assert.equal(alert.metadata?.actorAgentId, devId)
  assert.match(alert.message, /INTEGRITY REFUSAL: .* was refused on "Task 1"; no change was made/)
  assert.deepEqual(alert.metadata?.refusal, { class: 'integrity', mutated: false })

  // 3. Multi-role agent cannot self-approve their implementation
  const task2Id = 'task-2'
  service.createTask({
    id: task2Id, listId: `work::workspace-${workspaceId}`, title: 'Task 2', status: 'ready', actorAgentId: multiId,
    metadata: { workspaceId, assignedAgentId: multiId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  service.updateTask({ id: task2Id, status: 'in_progress', actorAgentId: multiId })
  service.updateTask({ id: task2Id, status: 'ready_for_review', actorAgentId: multiId })
  assert.throws(() => {
    service.updateTask({ id: task2Id, status: 'review_in_progress', actorAgentId: multiId })
  }, /cannot review their own implementation/)

  // 4. Reviewer CAN approve dev's work
  service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: reviewerId, metadata: { assignedAgentId: reviewerId, requiredRoles: ['reviewer'] } })
  service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
  service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })

  // 5. Reviewer cannot self-QA their review
  // Reassign to reviewer with QA role for self-QA test
  rawDb.prepare(`UPDATE agent_instances SET role_json = ? WHERE id = ?`).run(JSON.stringify(['reviewer', 'qa']), reviewerId)
  service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId, metadata: { assignedAgentId: reviewerId, requiredRoles: ['qa'] } })
  
  // First move to qa_in_progress
  assert.throws(() => {
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: reviewerId })
  }, /cannot self-QA a review they performed/)

  // 6. Lead can do everything
  // Move to qa_in_progress then done
  service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: leadId })
  const qaPass = service.addQaResult({ workspaceId, taskId, agentId: leadId, outcome: 'pass', executedChecks: ['TP'] })
  service.updateTask({
    id: taskId, status: 'done', actorAgentId: leadId,
    metadata: { completionPolicy: 'non_git', nonGitResultRef: { kind: 'qa_result', id: qaPass.id } }
  })
  } finally {
    await memoryDb.close()
  }
})
