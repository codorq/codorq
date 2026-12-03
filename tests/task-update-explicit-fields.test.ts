process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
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
  const workspaceId = `ws-explicit-${Math.random().toString(36).slice(2)}`
  service.upsertWorkspace({ id: workspaceId, title: 'Explicit fields', paths: ['/tmp/explicit-fields'] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
  const lead = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['lead', 'reviewer'] })
  for (const agent of [dev, lead]) {
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
  }
  const listId = `work::workspace-${workspaceId}`
  return { db, service, workspaceId, listId, dev, lead }
}

function baseMetadata(workspaceId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspaceId, requiredRoles: ['dev'],
    acceptanceCriteria: ['keep the state'], testPlan: ['run the regression'],
    ...extra
  }
}

test('updateTaskAsync applies top-level assignedAgentId and external_key without a metadata envelope', async () => {
  const { db, service, workspaceId, listId, dev } = await setup()
  try {
    const task = service.createTask({ listId, title: 'Top-level fields', status: 'ready', metadata: baseMetadata(workspaceId) })

    const updated = await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, assignedAgentId: dev.id, external_key: 'EXT-async' })
    assert.equal(updated.metadata?.assignedAgentId, dev.id)
    assert.equal(updated.metadata?.external_key, 'EXT-async')

    const stored = await service.getTaskDetailAsync(task.id) as any
    assert.equal(stored.metadata.assignedAgentId, dev.id)
    assert.equal(stored.metadata.external_key, 'EXT-async')
  } finally {
    db.close()
  }
})

test('updateTaskAsync with assignedAgentId: null clears the assignment instead of ignoring it', async () => {
  const { db, service, workspaceId, listId, dev } = await setup()
  try {
    const task = service.createTask({
      listId, title: 'Clear assignment', status: 'ready',
      metadata: baseMetadata(workspaceId, { assignedAgentId: dev.id, routing: { assignedAgentId: dev.id } })
    })

    const cleared = await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, assignedAgentId: null })
    assert.equal(cleared.metadata?.assignedAgentId, undefined)
    assert.equal((cleared.metadata?.routing as Record<string, unknown> | undefined)?.assignedAgentId, undefined)
  } finally {
    db.close()
  }
})

// The pane-binding report measured a metadata-only task_update moving in_progress to
// ready_for_review and dropping assignedAgentId. Every path in updateTaskAsync that can change
// status or assignment without an explicit `status` guards on the status actually changing
// (repairStatusStageDrift only acts on a requested `ready`; withExecutionClaimAssignment and
// normalizeStatusStageRoutingMetadata return early when current === next). These cases carry the
// metadata shapes those paths read, so a regression in any of them fails here.
const METADATA_ONLY_SHAPES: Array<{ name: string, taskMetadata: Record<string, unknown>, write: Record<string, unknown> }> = [
  {
    name: 'plain progress note',
    taskMetadata: {},
    write: { implementationNotes: 'still working' }
  },
  {
    name: 'task still carrying an open-finding demotion record',
    taskMetadata: { openFindingRouting: { previousStatus: 'review_in_progress', nextStatus: 'changes_required', findingId: 'f-1', at: '2026-09-01T00:00:00.000Z' } },
    write: { implementationNotes: 'fixing the finding' }
  },
  {
    name: 'reviewer stage-routing hints on the row and in the write',
    taskMetadata: { lastReviewerAgentId: 'reviewer-1', routing: { requiredRoles: ['reviewer'] } },
    write: { reviewRouting: { requiredRoles: ['reviewer'] }, routing: { requiredRoles: ['reviewer'] } }
  }
]

for (const shape of METADATA_ONLY_SHAPES) {
  test(`metadata-only updateTaskAsync keeps in_progress and its assignee: ${shape.name}`, async () => {
    const { db, service, workspaceId, listId, dev } = await setup()
    try {
      const task = service.createTask({
        listId, title: `Active: ${shape.name}`, status: 'ready',
        metadata: baseMetadata(workspaceId, { assignedAgentId: dev.id, ...shape.taskMetadata })
      })
      await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })

      const after = await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, metadata: shape.write })
      assert.equal(after.status, 'in_progress')
      assert.equal(after.metadata?.assignedAgentId, dev.id)
    } finally {
      db.close()
    }
  })
}

test('metadata-only updateTaskAsync by a non-owner is rejected loudly, not turned into a silent reassignment', async () => {
  const { db, service, workspaceId, listId, dev, lead } = await setup()
  try {
    const task = service.createTask({
      listId, title: 'Lead annotates active work', status: 'ready',
      metadata: baseMetadata(workspaceId, { assignedAgentId: dev.id })
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })

    await assert.rejects(
      service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { leadNote: 'watching this one' } }),
      /claim rejected/
    )
    const stored = await service.getTaskDetailAsync(task.id) as any
    assert.equal(stored.status, 'in_progress')
    assert.equal(stored.metadata.assignedAgentId, dev.id)
  } finally {
    db.close()
  }
})
