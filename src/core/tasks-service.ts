import type { StorageAdapter } from '../db/adapter.js'
import type { PoolClient } from 'pg'
import { currentPostgresTransactionQuery } from '../db/postgres-transaction-context.js'
import { currentCorePrincipal } from './credentials/execution-context.js'
import { CoreAuthError } from './credentials/types.js'
import { CORE_QUERY_MAX_BYTES, CoreQueryLimitError } from './credentials/bounded-query.js'
import {
  listCapabilities,
  listCapabilitiesAsync,
  upsertCapability,
  upsertCapabilityAsync,
  type AgentCapabilityRow
} from '../db/capability.js'
import type { TaskStatus } from '../tasks/status.js'
import type { RuntimeLogger } from '../runtime/logger.js'
import { TaskListInputSchema } from './schemas.js'
import { parseJsonObject } from './metadata-utils.js'
import { normalizeTaskReleaseExecution } from './releases.js'
import { getSummaryWorkflowState, getSummaryWorkflowStateAsync, resolveSummaryWorkflowOwnerFromRows, type SummaryTaskWorkflowRecord } from './summary-workflow.js'
import type { TaskListRecord, TaskRecord } from './task-record-types.js'

export interface TaskServiceEvent {
  action: string
  entity: string
  entityId?: string
  actorAgent?: string
  projectPath?: string
  metadata?: Record<string, unknown>
}

export interface SummaryTaskWorkflowRowInput {
  summaryTaskId: string
  workspaceId: string
  workflow: string
  phase: string
  planStatus: string | null
  reviewStatus: string | null
  analysisStatus: string | null
  executionReady: number
  starterSpec: string | null
  starterTitle: string | null
  starterRosterJson: string | null
  livingBrief: string | null
  metadataJson: string | null
  createdAt: string
  updatedAt: string
}

export interface TasksServiceDeps {
  // The owning MemoryService supplies this; standalone fixtures may omit it.
  runBackground?: <T>(action: () => Promise<T>) => Promise<T>
  getAdapter: () => StorageAdapter
  namespace: string
  withNamespace: (
    metadata: Record<string, unknown> | undefined,
    namespace: string
  ) => Record<string, unknown> | undefined
  namespaceFromMetadata: (
    metadata: Record<string, unknown> | undefined,
    fallback: string
  ) => string
  toSummaryTaskWorkflowRecord: (row: SummaryTaskWorkflowRowInput) => SummaryTaskWorkflowRecord
  logEvent: (event: TaskServiceEvent) => void
  runtimeLogger?: RuntimeLogger
}

export interface TaskListByStatusItem {
  id: string
  title: string
  status: string
  priority: number
  complexity: number
  updatedAt: string
  kind?: string
  assignedAgentId?: string
  ownerAgent?: string
  tags?: string[]
  metadata?: Record<string, unknown>
}

export interface TaskListByStatusPage {
  items: TaskListByStatusItem[]
  truncated: boolean
}

export interface CapabilityEntryInput {
  family: string
  model: string
  capabilityTier: number
  notes?: string
  status?: 'active' | 'retired'
}

interface TaskListRow {
  id: string
  title: string
  agent: string | null
  projectPath: string | null
  tags: string | null
  createdAt: string
  updatedAt: string
  metadataJson: string | null
}

interface TaskRow {
  id: string
  listId: string
  title: string
  description: string | null
  status: TaskStatus
  priority: number
  complexity: number
  ownerAgent: string | null
  tags: string | null
  createdAt: string
  updatedAt: string
  metadataJson: string | null
  lastMcpSessionId?: string | null
}

interface VersionedTaskRow extends TaskRow {
  rowVersion?: string
}

// Keep the database snapshot token out of public task payloads and metadata. Unlike updated_at,
// xmin changes even when two writes have the same millisecond timestamp or bypass that column.
const postgresTaskVersions = new WeakMap<TaskRecord, string>()

export function getPostgresTaskVersion(task: TaskRecord): string {
  const version = postgresTaskVersions.get(task)
  if (!version) throw new Error(`Missing PostgreSQL task snapshot version: ${task.id}`)
  return version
}

interface TaskStatusRow {
  id: string
  title: string
  status: string
  priority: number
  complexity: number
  updatedAt: string
  ownerAgent: string | null
  tags: string | null
  metadataJson: string | null
}

function toTaskListRecord(row: TaskListRow): TaskListRecord {
  return {
    id: row.id,
    title: row.title,
    agent: row.agent || undefined,
    projectPath: row.projectPath || undefined,
    tags: row.tags ? row.tags.split(',') : [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    metadata: parseJsonObject(row.metadataJson)
  }
}

function toTaskRecord(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    listId: row.listId,
    title: row.title,
    description: row.description || undefined,
    status: row.status,
    priority: row.priority,
    complexity: row.complexity,
    ownerAgent: row.ownerAgent || undefined,
    tags: row.tags ? row.tags.split(',') : [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    metadata: parseJsonObject(row.metadataJson),
    lastMcpSessionId: row.lastMcpSessionId || undefined,
    releaseId: (row as { releaseId?: string | null }).releaseId ?? null,
    releaseExecution: normalizeTaskReleaseExecution((row as { releaseExecution?: string | null }).releaseExecution)
  }
}

export function getTaskList(deps: TasksServiceDeps, listId: string): TaskListRecord | null {
  const adapter = deps.getAdapter()
  if (adapter.engine !== 'sqlite') {
    throw new Error('getTaskList called synchronously on non-sqlite engine. Use getTaskListAsync instead.')
  }
  const row = adapter.requireSqlite().prepare(`
    SELECT id, title, agent, project_path as projectPath, tags,
           created_at as createdAt, updated_at as updatedAt,
           metadata_json as metadataJson
    FROM task_lists
    WHERE id = ?
  `).get(listId) as TaskListRow | undefined
  return row ? toTaskListRecord(row) : null
}

export async function getTaskListAsync(
  deps: TasksServiceDeps,
  listId: string
): Promise<TaskListRecord | null> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') return getTaskList(deps, listId)
  const result = await adapter.requirePostgres().query<TaskListRow>(`
    SELECT id, title, agent, project_path as "projectPath", tags,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           metadata_json as "metadataJson"
    FROM task_lists
    WHERE id = $1
  `, [listId])
  return result.rows[0] ? toTaskListRecord(result.rows[0]) : null
}

export function insertTaskEvent(
  deps: TasksServiceDeps,
  listId: string,
  taskId: string | undefined,
  eventType: string,
  actorAgent?: string,
  payload?: Record<string, unknown>,
  actorAgentId?: string
): void {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'postgres') {
    const insert = () => insertTaskEventAsync(
      deps,
      listId,
      taskId,
      eventType,
      actorAgent,
      payload,
      actorAgentId
    )
    void (deps.runBackground ? deps.runBackground(insert) : insert()).catch((error) => {
      deps.runtimeLogger?.error('memory-service', 'insert-task-event-bg-fail', {
        error: error instanceof Error ? error.message : String(error),
        eventType
      })
    })
    return
  }
  const payloadWithNamespace = payload
    ? { ...payload, namespace: deps.namespace }
    : { namespace: deps.namespace }
  adapter.requireSqlite().prepare(`
    INSERT INTO task_events (
      list_id, task_id, event_type, actor_agent, actor_agent_id, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    listId,
    taskId || null,
    eventType,
    actorAgent || null,
    actorAgentId || null,
    JSON.stringify(payloadWithNamespace),
    new Date().toISOString()
  )
}

export async function insertTaskEventAsync(
  deps: TasksServiceDeps,
  listId: string,
  taskId: string | undefined,
  eventType: string,
  actorAgent?: string,
  payload?: Record<string, unknown>,
  actorAgentId?: string,
  client?: PoolClient
): Promise<void> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    insertTaskEvent(deps, listId, taskId, eventType, actorAgent, payload, actorAgentId)
    return
  }
  const payloadWithNamespace = payload
    ? { ...payload, namespace: deps.namespace }
    : { namespace: deps.namespace }
  await (client ?? adapter.requirePostgres()).query(`
    INSERT INTO task_events (
      list_id, task_id, event_type, actor_agent, actor_agent_id, payload_json, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [
    listId,
    taskId || null,
    eventType,
    actorAgent || null,
    actorAgentId || null,
    JSON.stringify(payloadWithNamespace),
    new Date().toISOString()
  ])
}

export function upsertTaskList(deps: TasksServiceDeps, input: unknown): TaskListRecord {
  const adapter = deps.getAdapter()
  if (adapter.engine !== 'sqlite') {
    throw new Error('upsertTaskList called synchronously on non-sqlite engine. Use upsertTaskListAsync instead.')
  }
  const parsed = TaskListInputSchema.parse(input)
  const metadata = deps.withNamespace(parsed.metadata, deps.namespace)
  const existing = getTaskList(deps, parsed.id)
  if (existing && deps.namespaceFromMetadata(existing.metadata, deps.namespace) !== deps.namespace) {
    throw new Error(`Task list namespace mismatch: ${parsed.id}`)
  }
  const now = new Date().toISOString()
  const title = parsed.title || parsed.id
  adapter.requireSqlite().prepare(`
    INSERT INTO task_lists (
      id, title, agent, project_path, tags, created_at, updated_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      agent = COALESCE(excluded.agent, task_lists.agent),
      project_path = COALESCE(excluded.project_path, task_lists.project_path),
      tags = COALESCE(excluded.tags, task_lists.tags),
      updated_at = excluded.updated_at,
      metadata_json = COALESCE(excluded.metadata_json, task_lists.metadata_json)
  `).run(
    parsed.id,
    title,
    parsed.agent || null,
    parsed.projectPath || null,
    parsed.tags?.length ? parsed.tags.join(',') : null,
    now,
    now,
    metadata ? JSON.stringify(metadata) : null
  )
  insertTaskEvent(deps, parsed.id, undefined, 'task_list_upsert', parsed.agent, {
    title,
    projectPath: parsed.projectPath || null
  })
  const out = getTaskList(deps, parsed.id)
  if (!out) throw new Error(`Unable to load task list: ${parsed.id}`)
  deps.logEvent({
    action: 'write',
    entity: 'task_list',
    entityId: parsed.id,
    actorAgent: parsed.agent,
    projectPath: parsed.projectPath,
    metadata: { title }
  })
  return out
}

export async function upsertTaskListAsync(
  deps: TasksServiceDeps,
  input: unknown
): Promise<TaskListRecord> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') return upsertTaskList(deps, input)
  const parsed = TaskListInputSchema.parse(input)
  const metadata = deps.withNamespace(parsed.metadata, deps.namespace)
  const existing = await getTaskListAsync(deps, parsed.id)
  if (existing && deps.namespaceFromMetadata(existing.metadata, deps.namespace) !== deps.namespace) {
    throw new Error(`Task list namespace mismatch: ${parsed.id}`)
  }
  const now = new Date().toISOString()
  const title = parsed.title || parsed.id
  await adapter.requirePostgres().query(`
    INSERT INTO task_lists (
      id, title, agent, project_path, tags, created_at, updated_at, metadata_json
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT(id) DO UPDATE SET
      title = EXCLUDED.title,
      agent = COALESCE(EXCLUDED.agent, task_lists.agent),
      project_path = COALESCE(EXCLUDED.project_path, task_lists.project_path),
      tags = COALESCE(EXCLUDED.tags, task_lists.tags),
      updated_at = EXCLUDED.updated_at,
      metadata_json = COALESCE(EXCLUDED.metadata_json, task_lists.metadata_json)
  `, [
    parsed.id,
    title,
    parsed.agent || null,
    parsed.projectPath || null,
    parsed.tags?.length ? parsed.tags.join(',') : null,
    now,
    now,
    metadata ? JSON.stringify(metadata) : null
  ])
  await insertTaskEventAsync(deps, parsed.id, undefined, 'task_list_upsert', parsed.agent, {
    title,
    projectPath: parsed.projectPath || null
  })
  const out = await getTaskListAsync(deps, parsed.id)
  if (!out) throw new Error(`Unable to load task list: ${parsed.id}`)
  deps.logEvent({
    action: 'write',
    entity: 'task_list',
    entityId: parsed.id,
    actorAgent: parsed.agent,
    projectPath: parsed.projectPath,
    metadata: { title }
  })
  return out
}

export function getTaskById(deps: TasksServiceDeps, taskId: string): TaskRecord | null {
  const adapter = deps.getAdapter()
  if (adapter.engine !== 'sqlite') {
    throw new Error('getTaskById called synchronously on non-sqlite engine. Use getTaskByIdAsync instead.')
  }
  const row = adapter.requireSqlite().prepare(`
    SELECT t.id, t.list_id as listId, t.title, t.description, t.status,
           t.priority, t.complexity, t.owner_agent as ownerAgent, t.tags,
           t.created_at as createdAt, t.updated_at as updatedAt,
           t.metadata_json as metadataJson, t.last_mcp_session_id as lastMcpSessionId,
           t.release_id as releaseId, t.release_execution as releaseExecution
    FROM tasks t
    WHERE t.id LIKE ? || '%'
    ORDER BY t.created_at DESC
    LIMIT 1
  `).get(taskId) as VersionedTaskRow | undefined
  if (!row) return null
  const task = toTaskRecord(row)
  task.workflow = getSummaryWorkflowState({ getAdapter: deps.getAdapter, getSqliteDb: () => adapter.requireSqlite() }, task.id, task.metadata) || undefined
  return task
}

export async function getTaskByIdAsync(
  deps: TasksServiceDeps,
  taskId: string
): Promise<TaskRecord | null> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') return getTaskById(deps, taskId)
  const result = await adapter.requirePostgres().query<VersionedTaskRow>(`
    SELECT t.xmin::text as "rowVersion", t.id, t.list_id as "listId", t.title, t.description, t.status,
           t.priority, t.complexity, t.owner_agent as "ownerAgent", t.tags,
           to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           t.metadata_json as "metadataJson", t.last_mcp_session_id as "lastMcpSessionId",
           t.release_id as "releaseId", t.release_execution as "releaseExecution"
    FROM tasks t
    WHERE t.id LIKE $1 || '%'
    ORDER BY t.created_at DESC
    LIMIT 1
  `, [taskId])
  const row = result.rows[0]
  if (!row) return null
  const task = toTaskRecord(row)
  task.workflow = await getSummaryWorkflowStateAsync({ getAdapter: deps.getAdapter, getSqliteDb: () => adapter.requireSqlite() }, task.id, task.metadata) || undefined
  if (row.rowVersion) postgresTaskVersions.set(task, row.rowVersion)
  return task
}

// Credential-only, exact row read: legacy detail/workflow enrichment is deliberately absent.
// All ancestry evidence is thin, finite and read on the already-authorized transaction client.
export async function getTaskForCoreTransitionAsync(deps: TasksServiceDeps, taskId: string): Promise<TaskRecord | null> {
  const principal = currentCorePrincipal()
  if (!principal) throw new CoreAuthError('authentication_required')
  if (deps.getAdapter().engine !== 'postgres') throw new CoreAuthError('policy_denied')
  const query = currentPostgresTransactionQuery()
  const result = await query<{ payload: (VersionedTaskRow & { transitionScope: unknown }) | null }>(`
    WITH RECURSIVE transition_scope AS (
      SELECT t.id, t.list_id, scope.metadata, ARRAY[t.id]::text[] AS seen, 0 AS depth
      FROM tasks t
      CROSS JOIN LATERAL (SELECT CASE WHEN t.metadata_json IS JSON OBJECT THEN
        (SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
         FROM jsonb_each(t.metadata_json::jsonb)
         WHERE key IN ('workspaceId', 'namespace', 'parentTaskId', 'summaryTaskId'))
        ELSE NULL END AS metadata) scope
      WHERE t.id = $1
      UNION ALL
      SELECT p.id, p.list_id, scope.metadata, c.seen || p.id, c.depth + 1
      FROM transition_scope c
      JOIN tasks p ON p.id = COALESCE(
        CASE WHEN jsonb_typeof(c.metadata -> 'parentTaskId') = 'string'
          THEN NULLIF(btrim(c.metadata ->> 'parentTaskId'), '') END,
        CASE WHEN jsonb_typeof(c.metadata -> 'summaryTaskId') = 'string'
          AND btrim(c.metadata ->> 'summaryTaskId') <> c.id
          THEN NULLIF(btrim(c.metadata ->> 'summaryTaskId'), '') END)
      CROSS JOIN LATERAL (SELECT CASE WHEN p.metadata_json IS JSON OBJECT THEN
        (SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
         FROM jsonb_each(p.metadata_json::jsonb)
         WHERE key IN ('workspaceId', 'namespace', 'parentTaskId', 'summaryTaskId'))
        ELSE NULL END AS metadata) scope
      WHERE c.depth < 127 AND NOT p.id = ANY(c.seen)
    ), transition_evidence AS (
      SELECT jsonb_agg(jsonb_build_object('id', n.id, 'listId', n.list_id, 'metadata', n.metadata,
        'workflowWorkspaceIds', (SELECT COALESCE(jsonb_agg(w.workspace_id), '[]'::jsonb)
          FROM (SELECT workspace_id FROM summary_task_workflows
                WHERE summary_task_id = n.id LIMIT 2) w))) AS payload
      FROM transition_scope n
    ), transition_row AS (
    SELECT t.xmin::text AS "rowVersion", t.id, t.list_id AS "listId", t.title, t.description, t.status,
      t.priority, t.complexity, t.owner_agent AS "ownerAgent", t.tags,
      to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
      t.metadata_json AS "metadataJson", t.last_mcp_session_id AS "lastMcpSessionId",
      t.release_id AS "releaseId", t.release_execution AS "releaseExecution",
      CASE WHEN octet_length(e.payload::text) <= ${CORE_QUERY_MAX_BYTES}
        THEN e.payload ELSE NULL END AS "transitionScope"
    FROM tasks t CROSS JOIN transition_evidence e WHERE t.id = $1 LIMIT 1
    ) SELECT CASE WHEN octet_length(to_jsonb(r)::text) <= ${CORE_QUERY_MAX_BYTES}
      THEN to_jsonb(r) ELSE NULL END AS payload FROM transition_row r LIMIT 1
  `, [taskId])
  if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  if (result.rows.length > 1) throw new CoreAuthError('scope_denied')
  if (!result.rows.length) return null
  const row = result.rows[0].payload
  if (!row || Buffer.byteLength(JSON.stringify(row)) > CORE_QUERY_MAX_BYTES) throw new CoreQueryLimitError()
  const task = toTaskRecord(row)
  const scope = row.transitionScope
  if (!Array.isArray(scope) || !scope.length || scope.length > 128 ||
    Buffer.byteLength(JSON.stringify(scope)) > CORE_QUERY_MAX_BYTES) throw new CoreQueryLimitError()
  const expectedList = `${principal.actor.namespace}::workspace-${principal.actor.workspaceId}`
  const nodes = new Map<string, { id: string; metadata: Record<string, unknown> }>()
  for (const node of scope) {
    const metadata = node?.metadata
    if (typeof node?.id !== 'string' || nodes.has(node.id) || node.listId !== expectedList ||
      !metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
      metadata.workspaceId !== principal.actor.workspaceId ||
      metadata.namespace !== undefined && metadata.namespace !== principal.actor.namespace ||
      !Array.isArray(node.workflowWorkspaceIds) || node.workflowWorkspaceIds.length > 1 ||
      node.workflowWorkspaceIds.some((workspace: unknown) => workspace !== principal.actor.workspaceId)) {
      throw new CoreAuthError('scope_denied')
    }
    nodes.set(node.id, { id: node.id, metadata })
  }
  if (task.id !== taskId || task.listId !== expectedList ||
    task.metadata?.workspaceId !== principal.actor.workspaceId ||
    task.metadata.namespace !== undefined && task.metadata.namespace !== principal.actor.namespace ||
    !resolveSummaryWorkflowOwnerFromRows(task.id, nodes) || !row.rowVersion) throw new CoreAuthError('scope_denied')
  postgresTaskVersions.set(task, row.rowVersion)
  return task
}

export async function listTasksByStatus(
  deps: TasksServiceDeps,
  listId: string,
  status: TaskStatus,
  opts: { limit?: number; assignedAgentId?: string } = {}
): Promise<TaskListByStatusPage> {
  const safeLimit = Math.min(Math.max(1, Math.floor(opts.limit || 50)), 200)
  const fetchLimit = safeLimit + 1
  const adapter = deps.getAdapter()
  let rows: TaskStatusRow[]
  if (adapter.engine === 'sqlite') {
    const sql = opts.assignedAgentId
      ? `SELECT id, title, status, priority, complexity, updated_at as updatedAt, owner_agent as ownerAgent, tags, metadata_json as metadataJson FROM tasks WHERE list_id = ? AND status = ? AND json_extract(metadata_json, '$.assignedAgentId') = ? ORDER BY updated_at DESC LIMIT ?`
      : `SELECT id, title, status, priority, complexity, updated_at as updatedAt, owner_agent as ownerAgent, tags, metadata_json as metadataJson FROM tasks WHERE list_id = ? AND status = ? ORDER BY updated_at DESC LIMIT ?`
    rows = opts.assignedAgentId
      ? adapter.requireSqlite().prepare(sql).all(listId, status, opts.assignedAgentId, fetchLimit) as TaskStatusRow[]
      : adapter.requireSqlite().prepare(sql).all(listId, status, fetchLimit) as TaskStatusRow[]
  } else {
    const sql = opts.assignedAgentId
      ? `SELECT id, title, status, priority, complexity, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt", owner_agent as "ownerAgent", tags, metadata_json as "metadataJson" FROM tasks WHERE list_id = $1 AND status = $2 AND metadata_json::jsonb->>'assignedAgentId' = $3 ORDER BY updated_at DESC LIMIT $4`
      : `SELECT id, title, status, priority, complexity, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt", owner_agent as "ownerAgent", tags, metadata_json as "metadataJson" FROM tasks WHERE list_id = $1 AND status = $2 ORDER BY updated_at DESC LIMIT $3`
    const params = opts.assignedAgentId
      ? [listId, status, opts.assignedAgentId, fetchLimit]
      : [listId, status, fetchLimit]
    rows = (await adapter.requirePostgres().query<TaskStatusRow>(sql, params)).rows
  }
  const truncated = rows.length > safeLimit
  return {
    items: (truncated ? rows.slice(0, safeLimit) : rows).map((row) => {
      const metadata = parseJsonObject(row.metadataJson)
      return {
        id: row.id,
        title: row.title,
        status: row.status,
        priority: row.priority,
        complexity: row.complexity,
        updatedAt: row.updatedAt,
        kind: typeof metadata?.kind === 'string' ? metadata.kind : undefined,
        assignedAgentId: typeof metadata?.assignedAgentId === 'string'
          ? metadata.assignedAgentId
          : undefined,
        ownerAgent: row.ownerAgent || undefined,
        tags: row.tags ? row.tags.split(',').filter(Boolean) : undefined,
        metadata
      }
    }),
    truncated
  }
}

export function listCapabilityMatrix(deps: TasksServiceDeps): AgentCapabilityRow[] {
  return listCapabilities(deps.getAdapter().requireSqlite())
}

export async function listCapabilityMatrixAsync(
  deps: TasksServiceDeps
): Promise<AgentCapabilityRow[]> {
  const adapter = deps.getAdapter()
  return adapter.engine === 'sqlite'
    ? listCapabilities(adapter.requireSqlite())
    : listCapabilitiesAsync(adapter.requirePostgres())
}

export function upsertCapabilityEntry(
  deps: TasksServiceDeps,
  entry: CapabilityEntryInput
): AgentCapabilityRow {
  return upsertCapability(deps.getAdapter().requireSqlite(), entry)
}

export async function upsertCapabilityEntryAsync(
  deps: TasksServiceDeps,
  entry: CapabilityEntryInput
): Promise<AgentCapabilityRow> {
  const adapter = deps.getAdapter()
  return adapter.engine === 'sqlite'
    ? upsertCapability(adapter.requireSqlite(), entry)
    : upsertCapabilityAsync(adapter.requirePostgres(), entry)
}
