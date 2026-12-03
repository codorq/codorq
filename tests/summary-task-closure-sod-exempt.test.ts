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

  const workspaceId = 'ws-summary-sod'
  const devId = 'agent-dev'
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
  reg(leadId, ['lead'])

  return { memoryDb, service, workspaceId, devId, leadId }
}

test('summary closure: lead closes its own summary straight to done from ready', async () => {
  const { memoryDb, service, workspaceId, leadId } = await setup()
  try {
    const taskId = 'summary-ready'
    service.createTask({
      id: taskId, listId: `work::workspace-${workspaceId}`, title: '[Summary] Delivery', status: 'ready', actorAgentId: leadId,
      metadata: { workspaceId, isSummaryTask: true, summaryTask: true, requiredRoles: ['lead'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: leadId })

    assert.equal(service.getTaskDetail(taskId)?.status, 'done')
  } finally {
    await memoryDb.close()
  }
})

test('summary closure: lead closes its own summary from in_progress despite being the mover (self-QA exempt)', async () => {
  const { memoryDb, service, workspaceId, leadId } = await setup()
  try {
    const taskId = 'summary-inprogress'
    service.createTask({
      id: taskId, listId: `work::workspace-${workspaceId}`, title: '[Summary] Delivery', status: 'ready', actorAgentId: leadId,
      metadata: { workspaceId, isSummaryTask: true, summaryTask: true, requiredRoles: ['lead'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    // Moving to in_progress records the lead as implementer; without the summary
    // exemption the done transition is rejected as self-QA, and without the
    // coordination-close transition in_progress -> done is not a valid edge.
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: leadId })
    service.updateTask({ id: taskId, status: 'done', actorAgentId: leadId })

    assert.equal(service.getTaskDetail(taskId)?.status, 'done')
  } finally {
    await memoryDb.close()
  }
})

test('summary exemption does not leak: implementer still cannot self-QA a regular task', async () => {
  const { memoryDb, service, workspaceId, leadId } = await setup()
  try {
    const taskId = 'regular'
    service.createTask({
      id: taskId, listId: `work::workspace-${workspaceId}`, title: 'Regular Task', status: 'ready', actorAgentId: leadId,
      metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    // Lead implements the regular task, then tries to self-QA it to done. The
    // implementer-self-QA guard rejects this even for a lead on a non-summary task.
    service.updateTask({ id: taskId, status: 'in_progress', actorAgentId: leadId })
    assert.throws(() => {
      service.updateTask({ id: taskId, status: 'done', actorAgentId: leadId })
    }, /cannot perform QA on their own implementation/)
  } finally {
    await memoryDb.close()
  }
})
