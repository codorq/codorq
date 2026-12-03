import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { resolveTaskWorkspaceId } from '../src/core/tasks-crud.js'
import type { TaskRecord } from '../src/core/service.js'

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    mcpSessionId: 'mcp:test'
  } as any)
  const workspaceId = `ws-recovery-derivation-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'Recovery Derivation', paths: [`/tmp/${workspaceId}`] })
  const lead = await service.registerAgentInstance({
    workspaceId,
    family: 'codex',
    roles: ['lead'],
    claimLeadIfMissing: true,
    metadata: { nonTerminal: true }
  })
  const dev = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    metadata: { nonTerminal: true }
  })
  for (const agent of [lead, dev]) {
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${agent.id}-session` })
  }
  return { db, service, workspaceId, lead, dev }
}

function expireAgent(db: Awaited<ReturnType<typeof createTestMemoryDb>>, agentId: string): void {
  const now = new Date().toISOString()
  db.raw().prepare(`
    UPDATE agent_instances
    SET status = 'expired', expires_at = ?, updated_at = ?
    WHERE id = ?
  `).run(now, now, agentId)
}

// Since task a36c7bdd, creating a task in a workspace list persists metadata.workspaceId, so this
// shape can no longer be produced through the API. It still exists on disk for rows written before
// that landed, which is exactly what the recovery derivation below has to keep handling -- so the
// fixture now strips the scope directly, and the assertions it guards are unchanged.
function createTaskWithoutWorkspaceMetadata(
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  service: MemoryService,
  workspaceId: string,
  assigneeId: string,
  title: string
) {
  const created = service.createTask({
    listId: `work::workspace-${workspaceId}`,
    title,
    status: 'ready',
    metadata: {
      assignedAgentId: assigneeId,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['done'],
      testPlan: ['verify']
    }
  })
  const legacyMetadata = { ...(created.metadata || {}) }
  delete legacyMetadata.workspaceId
  db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?')
    .run(JSON.stringify(legacyMetadata), created.id)
  const task = (service as any).getTaskById(created.id) as TaskRecord
  assert.equal(task.metadata?.workspaceId, undefined, 'precondition: task carries no metadata.workspaceId')
  return task
}

test('lead recovers an in_progress task pinned to an expired agent when the task has no metadata.workspaceId', async () => {
  const { db, service, workspaceId, lead, dev } = await setup()
  try {
    const task = createTaskWithoutWorkspaceMetadata(db, service, workspaceId, dev.id, 'Stranded implementation')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })

    expireAgent(db, dev.id)

    const replacement = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: replacement.id, sessionId: `${replacement.id}-session` })

    assert.throws(
      () => service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: replacement.id, actorAgent: 'claude' }),
      /claim rejected/,
      'the replacement cannot take over its own work: the claim guard still holds the task for the expired owner'
    )

    assert.throws(
      () => service.updateTask({
        id: task.id,
        actorAgentId: lead.id,
        actorAgent: 'codex',
        metadata: { workspaceId }
      }),
      /claim rejected/,
      'the metadata-only workaround the old error message forced the lead into is itself blocked'
    )

    const recovered = service.updateTask({
      id: task.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: {
        enabled: true,
        replacementAgentId: replacement.id,
        reason: 'owner expired mid-implementation; replacement re-registered from the same pane'
      }
    })

    assert.equal(recovered.status, 'in_progress')
    assert.equal(recovered.metadata?.assignedAgentId, replacement.id)
    assert.equal(recovered.metadata?.assignmentRecoveredFrom, dev.id)
    assert.equal(recovered.metadata?.assignmentRecoveredTo, replacement.id)

    const routed = service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: replacement.id,
      actorAgent: 'claude',
      metadata: { evidence: { branch: 'fix/example', commit: 'deadbee' } }
    })
    assert.equal(routed.status, 'ready_for_review', 'after recovery the replacement can route the stranded work')
  } finally {
    await db.close()
  }
})

test('assignmentRecovery still refuses a non-lead actor on a task without metadata.workspaceId', async () => {
  const { db, service, workspaceId, dev } = await setup()
  try {
    const task = createTaskWithoutWorkspaceMetadata(db, service, workspaceId, dev.id, 'Non-lead recovery attempt')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    expireAgent(db, dev.id)

    const other = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: other.id, sessionId: `${other.id}-session` })

    assert.throws(
      () => service.updateTask({
        id: task.id,
        actorAgentId: other.id,
        actorAgent: 'claude',
        assignmentRecovery: { enabled: true, reason: 'not my call' }
      }),
      /assignmentRecovery requires an authenticated lead actor/
    )

    const unchanged = await service.getTaskByIdAsync(task.id)
    assert.equal(unchanged?.metadata?.assignedAgentId, dev.id)
  } finally {
    await db.close()
  }
})

test('assignmentRecovery still honours an explicit metadata.workspaceId', async () => {
  const { db, service, workspaceId, lead, dev } = await setup()
  try {
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Explicit workspace metadata',
      status: 'ready',
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['done'],
        testPlan: ['verify']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    expireAgent(db, dev.id)

    const recovered = service.updateTask({
      id: task.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: { enabled: true, reason: 'dead assignee' }
    })
    assert.equal(recovered.status, 'ready')
    assert.equal(recovered.metadata?.assignedAgentId, undefined)
    assert.equal(recovered.metadata?.assignmentRecoveredFrom, dev.id)
  } finally {
    await db.close()
  }
})

test('the async recovery entry point resolves the workspace the same way', async () => {
  const { db, service, workspaceId, lead, dev } = await setup()
  try {
    const task = createTaskWithoutWorkspaceMetadata(db, service, workspaceId, dev.id, 'Async recovery entry')
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id, actorAgent: 'claude' })
    expireAgent(db, dev.id)

    const recovered = await service.updateTaskAsync({
      id: task.id,
      actorAgentId: lead.id,
      actorAgent: 'codex',
      assignmentRecovery: { enabled: true, reason: 'dead assignee' }
    })
    assert.equal(recovered.status, 'ready')
    assert.equal(recovered.metadata?.assignmentRecoveredFrom, dev.id)
  } finally {
    await db.close()
  }
})

test('resolveTaskWorkspaceId prefers metadata, falls back to the workspace list id, and reports nothing for foreign lists', () => {
  const deps = { options: { namespace: 'work' } } as any
  const workspaceTask = { listId: 'work::workspace-codorq-runtime' } as TaskRecord
  const foreignTask = { listId: 'work::inbox' } as TaskRecord

  assert.equal(resolveTaskWorkspaceId(deps, workspaceTask, { workspaceId: 'explicit-ws' }), 'explicit-ws')
  assert.equal(resolveTaskWorkspaceId(deps, workspaceTask, {}), 'codorq-runtime')
  assert.equal(resolveTaskWorkspaceId(deps, foreignTask, {}), undefined)
  assert.equal(resolveTaskWorkspaceId(deps, { listId: 'work::workspace-' } as TaskRecord, {}), undefined)
})
