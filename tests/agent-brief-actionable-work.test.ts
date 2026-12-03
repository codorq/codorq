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

async function setup(suffix: string) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const workspaceId = `ws-agent-brief-${suffix}`
  const listId = `work::workspace-${workspaceId}`
  service.upsertWorkspace({ id: workspaceId, title: 'Agent Brief Actionable Work', paths: [`/tmp/${workspaceId}`] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
  return { db, service, workspaceId, listId, dev }
}

// Regression for finding a6f1753c: an exact-assigned changes_required/qa_failed task showed up
// in assignedWork but never actionableWork, so a newly-live idle agent saw the assignment and
// still had no legal claim path surfaced -- it stayed in Presence Mode waiting for an
// instruction that never came.
test('agentBrief surfaces an exact-assigned changes_required task as actionable', async () => {
  const { db, service, workspaceId, listId, dev } = await setup('changes-required')
  try {
    const task = service.createTask({
      listId,
      title: 'Exact recovery assignment in changes_required',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    db.raw().prepare(`UPDATE tasks SET status = 'changes_required' WHERE id = ?`).run(task.id)

    const brief = await service.agentBrief(workspaceId, dev.id)
    assert.ok(brief)
    assert.ok(brief?.assignedWork.includes(task.title), 'the assignment must still appear in assignedWork')
    assert.ok(brief?.actionableWork.includes(task.title), 'a changes_required exact assignment must be actionable, not just visible')
  } finally {
    await db.close()
  }
})

test('agentBrief surfaces an exact-assigned qa_failed task as actionable', async () => {
  const { db, service, workspaceId, listId, dev } = await setup('qa-failed')
  try {
    const task = service.createTask({
      listId,
      title: 'Exact recovery assignment in qa_failed',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    db.raw().prepare(`UPDATE tasks SET status = 'qa_failed' WHERE id = ?`).run(task.id)

    const brief = await service.agentBrief(workspaceId, dev.id)
    assert.ok(brief)
    assert.ok(brief?.assignedWork.includes(task.title))
    assert.ok(brief?.actionableWork.includes(task.title), 'a qa_failed exact assignment must be actionable, not just visible')
  } finally {
    await db.close()
  }
})
