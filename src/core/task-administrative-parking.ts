import type { StorageAdapter } from '../db/adapter.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { TaskRecord } from './task-record-types.js'
import type { WorkspaceRecord } from './workspaces.js'
import { namespaceFromMetadata } from './task-metadata-merge.js'

export interface TaskAdministrativeParkingDeps {
  adapter: StorageAdapter
  /** Trusted service namespace; never sourced from MCP input. */
  namespace: string
  verifiedOperator: boolean
  verifiedActorAgentId?: string
  getTaskByIdAsync(taskId: string): Promise<TaskRecord | null>
  getTaskListAsync(listId: string): Promise<{ id: string; metadata?: Record<string, unknown> } | null>
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  insertTaskEvent(listId: string, taskId: string, eventType: string, actorAgent?: string, payload?: Record<string, unknown>, actorAgentId?: string): void
  insertTaskEventAsync(listId: string, taskId: string, eventType: string, actorAgent?: string, payload?: Record<string, unknown>, actorAgentId?: string, client?: any): Promise<void>
  invalidateCaches(workspaceId?: string): void
}

export interface TaskAdministrativeParkingInput {
  taskId: string
  workspaceId: string
  action: 'park' | 'unpark'
  /** Optimistic concurrency token copied from task.updatedAt. */
  expectedVersion: string
  /** Resolved from the bound MCP transport. Never accepted from the tool body. */
  actorAgentId?: string
}

function workspaceIdFromSerializedMetadata(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const metadata = JSON.parse(value) as Record<string, unknown>
    return typeof metadata.workspaceId === 'string' ? metadata.workspaceId : undefined
  } catch {
    return undefined
  }
}

export async function setTaskAdministrativeParkingAsync(
  deps: TaskAdministrativeParkingDeps,
  input: TaskAdministrativeParkingInput
): Promise<{ taskId: string; workspaceId: string; releaseExecution: 'hold' | 'inherit'; changed: boolean }> {
  const task = await deps.getTaskByIdAsync(input.taskId)
  if (!task) throw new Error(`Task not found: ${input.taskId}`)
  if (task.updatedAt !== input.expectedVersion) throw new Error('TASK_PARK_VERSION_CONFLICT')
  const taskWorkspaceId = typeof task.metadata?.workspaceId === 'string' ? task.metadata.workspaceId : undefined
  if (!taskWorkspaceId || input.workspaceId !== taskWorkspaceId) throw new Error('TASK_PARK_SCOPE_MISMATCH')
  assertTaskNamespace(deps.namespace, task.listId, task.metadata)
  const list = await deps.getTaskListAsync(task.listId)
  if (!list || list.id !== task.listId || namespaceFromMetadata(list.metadata, deps.namespace) !== deps.namespace) {
    throw new Error('TASK_PARK_NAMESPACE_MISMATCH')
  }

  let authority: 'operator' | 'lead'
  let actor: AgentInstanceRecord | null = null
  if (deps.verifiedOperator) {
    authority = 'operator'
  } else {
    if (!input.actorAgentId || input.actorAgentId !== deps.verifiedActorAgentId) throw new Error('TASK_PARK_UNBOUND_ACTOR')
    actor = await deps.getAgentInstanceByIdAsync(input.actorAgentId)
    const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
    if (!actor || actor.workspaceId !== input.workspaceId || !actor.roles.includes('lead') || workspace?.leadAgentId !== actor.id) {
      throw new Error('TASK_PARK_AUTHORITY_REQUIRED')
    }
    authority = 'lead'
  }

  const from = task.releaseExecution ?? 'inherit'
  const to = input.action === 'park' ? 'hold' : 'inherit'
  if (from === to) return { taskId: task.id, workspaceId: input.workspaceId, releaseExecution: to, changed: false }
  const now = new Date().toISOString()
  const payload = { action: input.action, policy: 'release_execution', from, to, authority, workspaceId: input.workspaceId, expectedVersion: input.expectedVersion, at: now }
  const eventType = input.action === 'park' ? 'task_administrative_parked' : 'task_administrative_unparked'
  const actorAgent = actor?.displayName || (authority === 'operator' ? 'operator' : undefined)

  if (deps.adapter.engine === 'sqlite') {
    const db = deps.adapter.requireSqlite()
    const transaction = db.transaction(() => {
      const current = db.prepare(`
        SELECT t.release_execution AS releaseExecution, t.updated_at AS updatedAt, t.metadata_json AS metadataJson,
          t.list_id AS listId, l.metadata_json AS listMetadataJson
        FROM tasks t LEFT JOIN task_lists l ON l.id = t.list_id WHERE t.id = ?
      `).get(task.id) as { releaseExecution?: string | null; updatedAt?: string; metadataJson?: string | null; listId?: string; listMetadataJson?: string | null } | undefined
      if (!current || current.updatedAt !== input.expectedVersion || workspaceIdFromSerializedMetadata(current.metadataJson) !== input.workspaceId ||
        !isNamespaceList(deps.namespace, current.listId) || !serializedNamespaceIs(current.listMetadataJson, deps.namespace) ||
        !serializedNamespaceIs(current.metadataJson, deps.namespace) || (current.releaseExecution ?? 'inherit') !== from) {
        throw new Error('TASK_PARK_CONFLICT')
      }
      const result = db.prepare('UPDATE tasks SET release_execution = ?, updated_at = ? WHERE id = ? AND updated_at = ? AND COALESCE(release_execution, \'inherit\') = ?').run(to, now, task.id, input.expectedVersion, from)
      if (result.changes !== 1) throw new Error('TASK_PARK_CONFLICT')
      deps.insertTaskEvent(task.listId, task.id, eventType, actorAgent, payload, actor?.id)
    })
    transaction()
  } else {
    const pool = deps.adapter.requirePostgres()
    const client = await pool.connect()
    let discard = false
    try {
      await client.query('BEGIN')
      const current = await client.query(`
        SELECT t.release_execution AS "releaseExecution",
          to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
          t.metadata_json AS "metadataJson",
          t.list_id AS "listId", l.metadata_json AS "listMetadataJson"
        FROM tasks t JOIN task_lists l ON l.id = t.list_id WHERE t.id = $1 FOR UPDATE OF t, l
      `, [task.id])
      if (current.rowCount !== 1 || current.rows[0].updatedAt !== input.expectedVersion || workspaceIdFromSerializedMetadata(current.rows[0].metadataJson) !== input.workspaceId ||
        !isNamespaceList(deps.namespace, current.rows[0].listId) || !serializedNamespaceIs(current.rows[0].listMetadataJson, deps.namespace) ||
        !serializedNamespaceIs(current.rows[0].metadataJson, deps.namespace) || (current.rows[0].releaseExecution ?? 'inherit') !== from) {
        throw new Error('TASK_PARK_CONFLICT')
      }
      const update = await client.query('UPDATE tasks SET release_execution = $1, updated_at = $2 WHERE id = $3 AND updated_at = $4', [to, now, task.id, input.expectedVersion])
      if (update.rowCount !== 1) throw new Error('TASK_PARK_CONFLICT')
      await deps.insertTaskEventAsync(task.listId, task.id, eventType, actorAgent, payload, actor?.id, client)
      await client.query('COMMIT')
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { discard = true }
      throw error
    } finally {
      client.release(discard)
    }
  }
  deps.invalidateCaches(input.workspaceId)
  return { taskId: task.id, workspaceId: input.workspaceId, releaseExecution: to, changed: true }
}

function assertTaskNamespace(namespace: string, listId: string, taskMetadata: Record<string, unknown> | undefined): void {
  if (!isNamespaceList(namespace, listId) || namespaceFromMetadata(taskMetadata, namespace) !== namespace) {
    throw new Error('TASK_PARK_NAMESPACE_MISMATCH')
  }
}

function isNamespaceList(namespace: string, listId: string | undefined): boolean {
  return Boolean(listId && listId.startsWith(`${namespace}::`))
}

function serializedNamespaceIs(value: string | null | undefined, namespace: string): boolean {
  if (typeof value !== 'string') return false
  try {
    return namespaceFromMetadata(JSON.parse(value) as Record<string, unknown>, namespace) === namespace
  } catch {
    return false
  }
}
