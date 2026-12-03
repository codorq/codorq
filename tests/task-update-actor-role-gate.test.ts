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
  const rawDb = memoryDb.raw()

  const workspaceId = 'ws-actor-gate'
  const devId = 'agent-dev'
  const reviewerId = 'agent-reviewer'
  const qaId = 'agent-qa'
  const leadId = 'agent-lead'

  const now = new Date().toISOString()
  rawDb.prepare(`
    INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(workspaceId, 'Test Workspace', 'work', leadId, 'locked', now, now)

  const reg = (id: string, roles: string[]) => {
    rawDb.prepare(`
      INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, workspaceId, 'antigravity', id, JSON.stringify(roles), 'active', now, now)
  }
  reg(devId, ['dev'])
  reg(reviewerId, ['reviewer'])
  reg(qaId, ['qa'])
  reg(leadId, ['lead'])

  return { memoryDb, service, workspaceId, devId, reviewerId, qaId, leadId }
}

test('actor-role gate: reviewer can review and QA can finish a task still assigned to dev (AC3a)', async () => {
  const { memoryDb, service, workspaceId, devId, reviewerId, qaId, leadId } = await setup()
  try {
    const taskId = 'task-a'
    service.createTask({
      id: taskId, listId: `work::workspace-${workspaceId}`, title: 'Task A', status: 'ready', actorAgentId: devId,
      metadata: { workspaceId, assignedAgentId: devId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: taskId, actorAgentId: leadId, metadata: { completionPolicy: 'non_git' } })
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })

    // Reviewer reviews without reassignment — actor is the authority gate, not assigned.
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: reviewerId })

    // QA agent (different identity) finishes — task still has assignedAgentId=devId.
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: qaId })
    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: qaId, outcome: 'pass', executedChecks: ['TP'] })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: qaId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const detail = service.getTaskDetail(taskId)
    assert.equal(detail?.status, 'done')
  } finally {
    await memoryDb.close()
  }
})

test('actor-role gate: lead can drive every transition regardless of assigned agent (AC3b)', async () => {
  const { memoryDb, service, workspaceId, devId, qaId, leadId } = await setup()
  try {
    const taskId = 'task-b'
    service.createTask({
      id: taskId, listId: `work::workspace-${workspaceId}`, title: 'Task B', status: 'ready', actorAgentId: devId,
      metadata: { workspaceId, assignedAgentId: devId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: taskId, actorAgentId: leadId, metadata: { completionPolicy: 'non_git' } })
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })

    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'qa_in_progress', actorAgentId: leadId })
    // The lead drives the transition; the PASS it closes on comes from an independent QA agent.
    const qaPass = service.addQaResult({ workspaceId, taskId, agentId: qaId, outcome: 'pass', executedChecks: ['TP'] })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: leadId, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const detail = service.getTaskDetail(taskId)
    assert.equal(detail?.status, 'done')
  } finally {
    await memoryDb.close()
  }
})

test('actor-role gate: dev-only actor cannot move task to ready_for_qa (AC3c)', async () => {
  const { memoryDb, service, workspaceId, devId, reviewerId } = await setup()
  try {
    const taskId = 'task-c'
    service.createTask({
      id: taskId, listId: `work::workspace-${workspaceId}`, title: 'Task C', status: 'ready', actorAgentId: devId,
      metadata: { workspaceId, assignedAgentId: devId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'ready_for_review', actorAgentId: devId })
    service.updateTask({ id: taskId, status: 'review_in_progress', actorAgentId: reviewerId })

    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'ready_for_qa', actorAgentId: devId })
    }, /requires 'reviewer' or 'lead' role/)
  } finally {
    await memoryDb.close()
  }
})
