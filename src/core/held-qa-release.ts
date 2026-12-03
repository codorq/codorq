import type { StorageAdapter } from '../db/adapter.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { TaskRecord } from './task-record-types.js'
import { namespaceFromMetadata } from './task-metadata-merge.js'
import { retireWakeTracking } from './wake-submission.js'

export interface HeldQaReleaseDeps {
  adapter: StorageAdapter
  namespace: string
  verifiedActorAgentId?: string
  getTaskByIdAsync(id: string): Promise<TaskRecord | null>
  getAgentInstanceByIdAsync(id: string): Promise<AgentInstanceRecord | null>
  insertTaskEvent(listId: string, taskId: string, eventType: string, actorAgent?: string, payload?: Record<string, unknown>, actorAgentId?: string): void
  insertTaskEventAsync(listId: string, taskId: string, eventType: string, actorAgent?: string, payload?: Record<string, unknown>, actorAgentId?: string, client?: any): Promise<void>
  invalidateCaches(workspaceId?: string): void
  publishTaskUpdated(workspaceId: string, payload: Record<string, unknown>): void
}

export interface HeldQaReleaseInput {
  taskId: string
  workspaceId: string
  expectedVersion: string
  reason: string
  /** Verified transport occupant, not an agent id accepted from the tool body. */
  actorAgentId?: string
}

function releasedMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const next = { ...metadata }
  const routing = next.routing && typeof next.routing === 'object' && !Array.isArray(next.routing)
    ? { ...next.routing as Record<string, unknown> } : {}
  for (const key of ['assignedAgentId', 'assignedDisplayName', 'qaAssignedAgentId', 'qaAssignedDisplayName']) {
    delete next[key]
    delete routing[key]
  }
  for (const key of ['claimedAt', 'claimedByStatus', 'claimMode']) delete routing[key]
  next.routing = routing
  return next
}

export async function releaseHeldQaClaimAsync(deps: HeldQaReleaseDeps, input: HeldQaReleaseInput) {
  const reason = input.reason.trim()
  if (!reason || reason.length > 1000) throw new Error('HELD_QA_RELEASE_REASON_REQUIRED')
  if (!input.actorAgentId || input.actorAgentId !== deps.verifiedActorAgentId) throw new Error('HELD_QA_RELEASE_UNBOUND_ACTOR')
  const actor = await deps.getAgentInstanceByIdAsync(input.actorAgentId)
  if (!actor || actor.workspaceId !== input.workspaceId || !['active', 'idle'].includes(actor.status) || !actor.roles.includes('qa')) {
    throw new Error('HELD_QA_RELEASE_OWNER_REQUIRED')
  }
  const task = await deps.getTaskByIdAsync(input.taskId)
  if (!task || task.updatedAt !== input.expectedVersion || task.status !== 'qa_in_progress' || task.releaseExecution !== 'hold' ||
      task.metadata?.workspaceId !== input.workspaceId || task.metadata?.assignedAgentId !== actor.id ||
      task.listId !== `${deps.namespace}::workspace-${input.workspaceId}` || namespaceFromMetadata(task.metadata, deps.namespace) !== deps.namespace) {
    throw new Error('HELD_QA_RELEASE_STATE_CONFLICT')
  }
  const now = new Date().toISOString()
  const metadata = retireWakeTracking(task.metadata, releasedMetadata(task.metadata || {}), 'qa_in_progress', 'ready_for_qa', now)
  const payload = { status: { from: 'qa_in_progress', to: 'ready_for_qa' }, heldQaClaimRelease: { reason, actorAgentId: actor.id, expectedVersion: input.expectedVersion } }
  if (deps.adapter.engine === 'sqlite') {
    const db = deps.adapter.requireSqlite()
    db.transaction(() => {
      const updated = db.prepare("UPDATE tasks SET status = 'ready_for_qa', metadata_json = ?, updated_at = ? WHERE id = ? AND updated_at = ? AND status = 'qa_in_progress' AND release_execution = 'hold' AND json_extract(metadata_json, '$.assignedAgentId') = ? AND json_extract(metadata_json, '$.workspaceId') = ? AND list_id = ? AND metadata_json = ?")
        .run(JSON.stringify(metadata), now, task.id, input.expectedVersion, actor.id, input.workspaceId, task.listId, JSON.stringify(task.metadata))
      if (updated.changes !== 1) throw new Error('HELD_QA_RELEASE_STATE_CONFLICT')
      deps.insertTaskEvent(task.listId, task.id, 'task_updated', actor.family, payload, actor.id)
    }).immediate()
  } else {
    const client = await deps.adapter.requirePostgres().connect()
    let discard = false
    try {
      await client.query('BEGIN')
      const updated = await client.query(`UPDATE tasks SET status = 'ready_for_qa', metadata_json = $1, updated_at = $2
        WHERE id = $3 AND updated_at = $4 AND status = 'qa_in_progress' AND release_execution = 'hold'
        AND metadata_json::jsonb ->> 'assignedAgentId' = $5 AND metadata_json::jsonb ->> 'workspaceId' = $6
        AND list_id = $7 AND metadata_json::jsonb = $8::jsonb`,
      [JSON.stringify(metadata), now, task.id, input.expectedVersion, actor.id, input.workspaceId, task.listId, JSON.stringify(task.metadata)])
      if (updated.rowCount !== 1) throw new Error('HELD_QA_RELEASE_STATE_CONFLICT')
      await deps.insertTaskEventAsync(task.listId, task.id, 'task_updated', actor.family, payload, actor.id, client)
      await client.query('COMMIT')
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally { client.release(discard) }
  }
  deps.invalidateCaches(input.workspaceId)
  deps.publishTaskUpdated(input.workspaceId, { taskId: task.id, title: task.title, status: 'ready_for_qa', changes: payload, actorAgentId: actor.id })
  return { taskId: task.id, workspaceId: input.workspaceId, status: 'ready_for_qa', releaseExecution: 'hold', previousOwnerAgentId: actor.id }
}
