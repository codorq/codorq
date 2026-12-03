import { ignorePostCommitEvidenceConflict, ignorePostCommitEvidenceConflictAsync } from './task-update-conflict.js'
import type { MetricEvent } from './task-metrics.js'
import { z } from 'zod'
import { currentCorePrincipal } from './credentials/execution-context.js'
import { boundedCorePostgresRows, CoreQueryLimitError } from './credentials/bounded-query.js'
import { CoreAuthError, type CorePrincipal } from './credentials/types.js'
import type { StorageAdapter } from '../db/adapter.js'
import { AllowedAgentSchema } from '../agents.js'
import { AGENT_ACTIVE_WORK_STATUSES, TaskStatusSchema, isTerminalTaskStatus, type TaskStatus } from '../tasks/status.js'
import { parseJsonObject } from './metadata-utils.js'
import { DEPENDENCY_TYPES, dependencyBlocksSql, isDependencySatisfied } from './dependency-satisfaction.js'
import { formatTaskEventActorLabel } from './task_event_actor_label.js'
import { TASK_METADATA_ARCHIVED_EVENT, TASK_METADATA_HISTORY_EVENT } from './task-metadata-contract.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type {
  TaskDependencyRecord,
  TaskEventRecord,
  TaskGraph,
  TaskGraphNode,
  TaskListRecord,
  TaskRecord
} from './task-record-types.js'
import {
  evaluateReleaseDispatchPolicy,
  RELEASE_DISPATCH_SQL_PREDICATE,
  listReleaseRowsAsync,
  normalizeReleaseExecutionMode,
  normalizeTaskReleaseExecution,
  DEFAULT_RELEASE_EXECUTION_MODE,
  type ReleaseRecord
} from './releases.js'

export const TaskDependencyInputSchema = z.object({
  taskId: z.string().min(1),
  dependsOnTaskId: z.string().min(1),
  depType: z.enum(DEPENDENCY_TYPES).optional(),
  actorAgent: AllowedAgentSchema.optional(),
  actorAgentId: z.string().min(1).optional()
})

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
  releaseId?: string | null
  releaseExecution?: string | null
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

interface TaskEventRow {
  id: number
  listId: string
  taskId: string | null
  eventType: string
  actorAgent: string | null
  actorAgentId: string | null
  payloadJson: string | null
  createdAt: string
}

export interface TaskGraphDeps {
  adapter: StorageAdapter
  namespace: string
  getTaskById(taskId: string): TaskRecord | null
  getTaskByIdAsync(taskId: string): Promise<TaskRecord | null>
  getTaskList(listId: string): TaskListRecord | null
  getTaskListAsync(listId: string): Promise<TaskListRecord | null>
  getAgentInstanceById(agentId: string): AgentInstanceRecord | null
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  insertTaskEvent(
    listId: string,
    taskId: string | undefined,
    eventType: string,
    actorAgent?: string,
    payload?: Record<string, unknown>,
    actorAgentId?: string
  ): void
  insertTaskEventAsync(
    listId: string,
    taskId: string | undefined,
    eventType: string,
    actorAgent?: string,
    payload?: Record<string, unknown>,
    actorAgentId?: string
  ): Promise<void>
  recordTaskExecutionEvidence(taskId: string, source: 'task_dependency', occurredAt?: string): void
  recordTaskExecutionEvidenceAsync(taskId: string, source: 'task_dependency', occurredAt?: string): Promise<void>
  computeDeliveryHealthSnapshot(task: TaskRecord, graph: TaskGraph): unknown
  logEvent(event: {
    action: string
    entity: string
    entityId?: string
    actorAgent?: string
    actorAgentId?: string
    projectPath?: string
    sessionId?: string
    metadata?: Record<string, unknown>
  }): void
}

export function addTaskDependency(deps: TaskGraphDeps, input: unknown): TaskDependencyRecord {
  const parsed = TaskDependencyInputSchema.parse(input)
  if (parsed.taskId === parsed.dependsOnTaskId) {
    throw new Error('A task cannot depend on itself.')
  }

  const task = deps.getTaskById(parsed.taskId)
  if (!task) throw new Error(`Task not found: ${parsed.taskId}`)
  const dependsOnTask = deps.getTaskById(parsed.dependsOnTaskId)
  if (!dependsOnTask) throw new Error(`Task not found: ${parsed.dependsOnTaskId}`)
  validateDependencyTasks(deps, task, dependsOnTask)

  const cyclePath = findDependencyCyclePath(deps, parsed.taskId, parsed.dependsOnTaskId)
  if (cyclePath) {
    throw new Error(`Adding dependency would create a cycle: ${cyclePath.join(' -> ')}`)
  }

  const depType = parsed.depType || 'blocks'
  const createdAt = new Date().toISOString()
  deps.adapter.requireSqlite().prepare(
    `
    INSERT OR IGNORE INTO task_dependencies (
      task_id, depends_on_task_id, dep_type, created_at
    ) VALUES (?, ?, ?, ?)
    `
  ).run(parsed.taskId, parsed.dependsOnTaskId, depType, createdAt)

  const actorInstance = parsed.actorAgentId ? deps.getAgentInstanceById(parsed.actorAgentId) : null
  deps.insertTaskEvent(task.listId, parsed.taskId, 'task_dependency_added', actorInstance?.displayName || parsed.actorAgent, {
    dependsOnTaskId: parsed.dependsOnTaskId,
    depType
  }, parsed.actorAgentId)
  ignorePostCommitEvidenceConflict(() => deps.recordTaskExecutionEvidence(parsed.taskId, 'task_dependency', createdAt), parsed.taskId)

  if (task.status === 'ready') {
    deps.adapter.requireSqlite().prepare("UPDATE tasks SET status = 'blocked', updated_at = ? WHERE id = ?").run(createdAt, task.id)
    deps.insertTaskEvent(task.listId, parsed.taskId, 'status_updated', 'system', {
      from: 'ready',
      to: 'blocked',
      reason: 'Dependency added'
    })
  }

  deps.logEvent({
    action: 'write',
    entity: 'task_dependency',
    entityId: `${parsed.taskId}:${parsed.dependsOnTaskId}:${depType}`,
    actorAgent: parsed.actorAgent,
    metadata: { taskId: parsed.taskId, dependsOnTaskId: parsed.dependsOnTaskId, depType }
  })

  return { taskId: parsed.taskId, dependsOnTaskId: parsed.dependsOnTaskId, depType, createdAt }
}

export async function addTaskDependencyAsync(deps: TaskGraphDeps, input: unknown): Promise<TaskDependencyRecord> {
  if (deps.adapter.engine === 'sqlite') return addTaskDependency(deps, input)

  const parsed = TaskDependencyInputSchema.parse(input)
  if (parsed.taskId === parsed.dependsOnTaskId) {
    throw new Error('A task cannot depend on itself.')
  }

  const task = await deps.getTaskByIdAsync(parsed.taskId)
  if (!task) throw new Error(`Task not found: ${parsed.taskId}`)
  const dependsOnTask = await deps.getTaskByIdAsync(parsed.dependsOnTaskId)
  if (!dependsOnTask) throw new Error(`Task not found: ${parsed.dependsOnTaskId}`)
  validateDependencyTasks(deps, task, dependsOnTask)

  const cyclePath = await findDependencyCyclePathAsync(deps, parsed.taskId, parsed.dependsOnTaskId)
  if (cyclePath) {
    throw new Error(`Adding dependency would create a cycle: ${cyclePath.join(' -> ')}`)
  }

  const depType = parsed.depType || 'blocks'
  const createdAt = new Date().toISOString()
  const pool = deps.adapter.requirePostgres()
  await pool.query(
    `
    INSERT INTO task_dependencies (
      task_id, depends_on_task_id, dep_type, created_at
    ) VALUES ($1, $2, $3, $4)
    ON CONFLICT DO NOTHING
    `,
    [parsed.taskId, parsed.dependsOnTaskId, depType, createdAt]
  )

  const actorInstance = parsed.actorAgentId ? await deps.getAgentInstanceByIdAsync(parsed.actorAgentId) : null
  await deps.insertTaskEventAsync(task.listId, parsed.taskId, 'task_dependency_added', actorInstance?.displayName || parsed.actorAgent, {
    dependsOnTaskId: parsed.dependsOnTaskId,
    depType
  }, parsed.actorAgentId)
  await ignorePostCommitEvidenceConflictAsync(() => deps.recordTaskExecutionEvidenceAsync(parsed.taskId, 'task_dependency', createdAt), parsed.taskId)

  if (task.status === 'ready') {
    await pool.query("UPDATE tasks SET status = 'blocked', updated_at = $1 WHERE id = $2", [createdAt, task.id])
    await deps.insertTaskEventAsync(task.listId, parsed.taskId, 'status_updated', 'system', {
      from: 'ready',
      to: 'blocked',
      reason: 'Dependency added'
    })
  }

  deps.logEvent({
    action: 'write',
    entity: 'task_dependency',
    entityId: `${parsed.taskId}:${parsed.dependsOnTaskId}:${depType}`,
    actorAgent: parsed.actorAgent,
    metadata: { taskId: parsed.taskId, dependsOnTaskId: parsed.dependsOnTaskId, depType }
  })

  return { taskId: parsed.taskId, dependsOnTaskId: parsed.dependsOnTaskId, depType, createdAt }
}

export function removeTaskDependency(deps: TaskGraphDeps, input: unknown): boolean {
  const parsed = TaskDependencyInputSchema.parse(input)
  const task = deps.getTaskById(parsed.taskId)
  if (!task) throw new Error(`Task not found: ${parsed.taskId}`)
  const dependsOnTask = deps.getTaskById(parsed.dependsOnTaskId)
  if (!dependsOnTask) throw new Error(`Task not found: ${parsed.dependsOnTaskId}`)

  const row = deps.adapter.requireSqlite().prepare(`
    SELECT 1 FROM task_dependencies
    WHERE task_id = ? AND depends_on_task_id = ?
  `).get(parsed.taskId, parsed.dependsOnTaskId)

  if (!row) return false

  deps.adapter.requireSqlite().prepare(`
    DELETE FROM task_dependencies
    WHERE task_id = ? AND depends_on_task_id = ?
  `).run(parsed.taskId, parsed.dependsOnTaskId)

  const actorInstance = parsed.actorAgentId ? deps.getAgentInstanceById(parsed.actorAgentId) : null
  deps.insertTaskEvent(task.listId, parsed.taskId, 'task_dependency_removed', actorInstance?.displayName || parsed.actorAgent, {
    dependsOnTaskId: parsed.dependsOnTaskId
  }, parsed.actorAgentId)
  ignorePostCommitEvidenceConflict(() => deps.recordTaskExecutionEvidence(parsed.taskId, 'task_dependency'), parsed.taskId)

  deps.logEvent({
    action: 'write',
    entity: 'task_dependency',
    entityId: `${parsed.taskId}:${parsed.dependsOnTaskId}:removed`,
    actorAgent: parsed.actorAgent,
    metadata: { taskId: parsed.taskId, dependsOnTaskId: parsed.dependsOnTaskId }
  })

  return true
}

export async function removeTaskDependencyAsync(deps: TaskGraphDeps, input: unknown): Promise<boolean> {
  if (deps.adapter.engine === 'sqlite') return removeTaskDependency(deps, input)

  const parsed = TaskDependencyInputSchema.parse(input)
  const task = await deps.getTaskByIdAsync(parsed.taskId)
  if (!task) throw new Error(`Task not found: ${parsed.taskId}`)
  const dependsOnTask = await deps.getTaskByIdAsync(parsed.dependsOnTaskId)
  if (!dependsOnTask) throw new Error(`Task not found: ${parsed.dependsOnTaskId}`)

  const pool = deps.adapter.requirePostgres()
  const result = await pool.query(`
    DELETE FROM task_dependencies
    WHERE task_id = $1 AND depends_on_task_id = $2
  `, [parsed.taskId, parsed.dependsOnTaskId])

  if (result.rowCount === 0) return false

  const actorInstance = parsed.actorAgentId ? await deps.getAgentInstanceByIdAsync(parsed.actorAgentId) : null
  await deps.insertTaskEventAsync(task.listId, parsed.taskId, 'task_dependency_removed', actorInstance?.displayName || parsed.actorAgent, {
    dependsOnTaskId: parsed.dependsOnTaskId
  }, parsed.actorAgentId)
  await ignorePostCommitEvidenceConflictAsync(() => deps.recordTaskExecutionEvidenceAsync(parsed.taskId, 'task_dependency'), parsed.taskId)

  deps.logEvent({
    action: 'write',
    entity: 'task_dependency',
    entityId: `${parsed.taskId}:${parsed.dependsOnTaskId}:removed`,
    actorAgent: parsed.actorAgent,
    metadata: { taskId: parsed.taskId, dependsOnTaskId: parsed.dependsOnTaskId }
  })

  return true
}

export function listReadyTasks(deps: TaskGraphDeps, listId: string, limit = 20): TaskRecord[] {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20
  const rows = deps.adapter.requireSqlite().prepare(
    `
    SELECT
      t.id as id,
      t.list_id as listId,
      t.title as title,
      t.description as description,
      t.status as status,
      t.priority as priority,
      t.complexity as complexity,
      t.owner_agent as ownerAgent,
      t.created_at as createdAt,
      t.updated_at as updatedAt,
      t.metadata_json as metadataJson
    FROM tasks t
    LEFT JOIN releases r ON r.id = t.release_id
    WHERE
      t.list_id = ?
      AND t.status IN ('ready')
      AND ${RELEASE_DISPATCH_SQL_PREDICATE}
      AND NOT EXISTS (
        SELECT 1
        FROM task_dependencies d
        JOIN tasks p ON p.id = d.depends_on_task_id
        WHERE
          d.task_id = t.id
          AND ${dependencyBlocksSql('sqlite')}
      )
    ORDER BY CASE WHEN t.priority = 5 THEN 0 ELSE t.priority END ASC, t.complexity ASC, t.updated_at DESC
    LIMIT ?
    `
  ).all(listId, safeLimit) as TaskRow[]

  const out = rows
    .map((row) => toTaskRecord(row))
    .filter((task) => namespaceFromMetadata(task.metadata, deps.namespace) === deps.namespace)
  deps.logEvent({
    action: 'read',
    entity: 'task_ready',
    entityId: listId,
    metadata: { listId, limit: safeLimit, resultCount: out.length }
  })
  return out
}

export async function listReadyTasksAsync(deps: TaskGraphDeps, listId: string, limit = 20): Promise<TaskRecord[]> {
  if (deps.adapter.engine === 'sqlite') return listReadyTasks(deps, listId, limit)

  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20
  const pool = deps.adapter.requirePostgres()
  const result = await pool.query<TaskRow>(
    `
    SELECT
      t.id as id,
      t.list_id as "listId",
      t.title as title,
      t.description as description,
      t.status as status,
      t.priority as priority,
      t.complexity as complexity,
      t.owner_agent as "ownerAgent",
      t.tags as tags,
      to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
      to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
      t.metadata_json as "metadataJson",
      t.last_mcp_session_id as "lastMcpSessionId"
    FROM tasks t
    LEFT JOIN releases r ON r.id = t.release_id
    WHERE
      t.list_id = $1
      AND t.status IN ('ready')
      AND ${RELEASE_DISPATCH_SQL_PREDICATE}
      AND NOT EXISTS (
        SELECT 1
        FROM task_dependencies d
        JOIN tasks p ON p.id = d.depends_on_task_id
        WHERE
          d.task_id = t.id
          AND ${dependencyBlocksSql('postgres')}
      )
    ORDER BY CASE WHEN t.priority = 5 THEN 0 ELSE t.priority END ASC, t.complexity ASC, t.updated_at DESC
    LIMIT $2
    `,
    [listId, safeLimit]
  )

  const out = result.rows
    .map((row) => toTaskRecord(row))
    .filter((task) => namespaceFromMetadata(task.metadata, deps.namespace) === deps.namespace)

  deps.logEvent({
    action: 'read',
    entity: 'task_ready',
    entityId: listId,
    metadata: { listId, limit: safeLimit, resultCount: out.length }
  })
  return out
}

// The lead-wake graph (task 47ba2db7). The stall rules and the dispatch diagnostics read every open
// task, but of the done and cancelled history only a bounded part, which is all that is loaded:
// - tasks carrying an open finding, whose owner decides whether the finding awaits the lead;
// - the newest done task, whose updatedAt is the last genuine progress;
// - one cancelled task per roster agent that still holds an open run. Cancelling does not stamp
//   execution.lastTransition, so such a run keeps its agent occupied, which only matters for an
//   agent that could be dispatched and needs one run to decide. A done transition always stamps it;
// - tasks recording an assignment recovery from a roster agent unless the recovery time is a valid
//   timestamp older than `recentSince`: the dispatch guard ignores those, but counts a recovery
//   with a missing or unparseable time whatever its age. Every writer stamps a valid time, so only
//   corrupt rows fall in that second case. "Valid" is decided by a round trip through the
//   database's own timestamp formatting, which a value passes only if JavaScript's Date.parse
//   reads it as the same instant; anything else is loaded and left to the guard itself;
// - tasks updated since `recentSince`. A timed recovery counts only inside its window and is
//   cleared only by newer work evidence, and both are written with the task.
// The roster is the workspace's active agents, the only ones the diagnostics evaluate. Of the rows
// loaded, the history keeps only the metadata fields below and no description, and dependency
// edges are read only for open tasks, because a finished parent blocks nothing.
export type LeadWakeScope = {
  rosterAgentIds: readonly string[]
  findingTaskIds: readonly string[]
  recentSince: string
}
export type TaskGraphOptions = { leadWake?: LeadWakeScope }

const TERMINAL_WAKE_FIELDS: ReadonlyArray<readonly string[]> = [
  ['namespace'],
  ['assignedAgentId'],
  ['requiredRoles'],
  ['implementationAssignedAgentId'],
  ['routing', 'implementationAssignedAgentId'],
  ['execution', 'lastTransition'],
  ['execution', 'inProgressSince'],
  ['execution', 'firstWorkEvidenceAt'],
  ['execution', 'lastActivityActorAgentId'],
  ['execution', 'lastActivityAt'],
  ['execution', 'lastTokenUsage'],
  ['lastImplementerAgentId'],
  ['lastActivityActorAgentId'],
  ['lastActivityAt'],
  ['lastActionAt'],
  ['firstWorkEvidenceAt'],
  ['assignmentRecoveredFrom'],
  ['assignmentRecoveredAt'],
  ['assignmentRecoveryMode'],
  ['assignedNotClaimed', 'targetAgentId'],
  ['assignedClaim', 'lastActionAt']
]

function terminalWakeFieldsSql(buildObject: string, read: (path: readonly string[]) => string): string {
  const groups = new Map<string, Array<readonly string[]>>()
  for (const path of TERMINAL_WAKE_FIELDS) groups.set(path[0], [...(groups.get(path[0]) ?? []), path])
  const entries = [...groups].map(([key, paths]) =>
    paths.length === 1 && paths[0].length === 1
      ? `'${key}', ${read(paths[0])}`
      : `'${key}', ${buildObject}(${paths.map((path) => `'${path[1]}', ${read(path)}`).join(', ')})`
  )
  return `${buildObject}(${entries.join(', ')})`
}

const TERMINAL_STATUS_SQL = `t.status IN ('done', 'cancelled')`

// The characters String.prototype.trim removes, so SQL can tell a blank run start as readStringValue does.
const JS_WHITESPACE = ' \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
const JS_WHITESPACE_PG = ' \\t\\n\\v\\f\\r\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff'

type LeadWakeSql = { description: string; metadata: string; join: string; where: string; dependencyWhere: string }

// `placeholder` binds a value and returns its marker; it is called in the order the markers appear
// in the statement, which SQLite's positional parameters require.
function leadWakeSql(
  engine: 'sqlite' | 'postgres',
  scope: LeadWakeScope,
  namespace: string,
  listId: string,
  placeholder: (value: unknown) => string
): LeadWakeSql {
  const list = (values: readonly string[]) => values.length > 0 ? values.map((value) => placeholder(value)).join(', ') : 'NULL'
  const activeRunStatuses = AGENT_ACTIVE_WORK_STATUSES.map((status) => `'${status}'`).join(', ')
  const description = `CASE WHEN ${TERMINAL_STATUS_SQL} THEN NULL ELSE t.description END`
  const dependencyWhere = `AND t.status NOT IN ('done', 'cancelled')`
  if (engine === 'sqlite') {
    const text = (alias: string, key: string) =>
      `CASE WHEN json_valid(${alias}.metadata_json) AND json_type(${alias}.metadata_json, '$.${key}') = 'text' THEN json_extract(${alias}.metadata_json, '$.${key}') END`
    const fields = terminalWakeFieldsSql('json_object', (path) => `t.metadata_json -> '$.${path.join('.')}'`)
    const recoveredAt = text('t', 'assignmentRecoveredAt')
    const where = `AND (t.status NOT IN ('done', 'cancelled')
      OR t.id IN (${list(scope.findingTaskIds)})
      OR t.id IN (SELECT r.id FROM (
        SELECT c.id, row_number() OVER (
          PARTITION BY ${text('c', 'assignedAgentId')}
          ORDER BY (${text('c', 'execution.inProgressSince')} GLOB '*[^${JS_WHITESPACE}]*') DESC, c.id
        ) AS rn
        FROM tasks c
        WHERE c.list_id = ${placeholder(listId)} AND c.status = 'cancelled'
          AND ${text('c', 'assignedAgentId')} IN (${list(scope.rosterAgentIds)})
          AND ${text('c', 'execution.lastTransition.to')} IN (${activeRunStatuses})
          AND ${text('c', 'execution.inProgressSince')} IS NOT NULL
      ) r WHERE r.rn = 1)
      OR (${text('t', 'assignmentRecoveredFrom')} IN (${list(scope.rosterAgentIds)})
        AND NOT COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${recoveredAt}) = ${recoveredAt} AND ${recoveredAt} < ${placeholder(scope.recentSince)}, 0))
      OR t.updated_at >= ${placeholder(scope.recentSince)}
      OR t.id = (SELECT n.id FROM tasks n WHERE n.list_id = ${placeholder(listId)} AND n.status = 'done'
        AND COALESCE(NULLIF(lower(trim(${text('n', 'namespace')})), ''), ${placeholder(namespace)}) = ${placeholder(namespace)}
        ORDER BY n.updated_at DESC LIMIT 1))`
    return {
      description,
      metadata: `CASE WHEN ${TERMINAL_STATUS_SQL} THEN
          CASE WHEN json_valid(t.metadata_json) AND json_type(t.metadata_json) = 'object' THEN ${fields} END
        ELSE t.metadata_json END`,
      join: '',
      where,
      dependencyWhere
    }
  }
  const text = (json: string, key: string) => {
    const path = `'{${key.split('.').join(',')}}'`
    return `CASE WHEN jsonb_typeof(${json} #> ${path}) = 'string' THEN ${json} #>> ${path} END`
  }
  const fields = terminalWakeFieldsSql('jsonb_build_object', (path) => `w.j #> '{${path.join(',')}}'`)
  const roster = `${placeholder([...scope.rosterAgentIds])}::text[]`
  const recoveredAt = text('w.j', 'assignmentRecoveredAt')
  const where = `AND (t.status NOT IN ('done', 'cancelled')
      OR t.id = ANY(${placeholder([...scope.findingTaskIds])}::text[])
      OR t.id IN (SELECT DISTINCT ON (r.agent) r.id FROM (
        SELECT c.id, ${text('cj.j', 'assignedAgentId')} AS agent, ${text('cj.j', 'execution.inProgressSince')} AS since
        FROM tasks c, LATERAL (SELECT codorq_try_jsonb(c.metadata_json) AS j) cj
        WHERE c.list_id = ${placeholder(listId)} AND c.status = 'cancelled'
          AND ${text('cj.j', 'execution.lastTransition.to')} IN (${activeRunStatuses})
      ) r
      WHERE r.agent = ANY(${roster}) AND r.since IS NOT NULL
      ORDER BY r.agent, (r.since ~ '[^${JS_WHITESPACE_PG}]') DESC, r.id)
      OR (${text('w.j', 'assignmentRecoveredFrom')} = ANY(${roster})
        AND NOT COALESCE(to_char(codorq_try_timestamptz(${recoveredAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') = ${recoveredAt}
          AND ${recoveredAt} < ${placeholder(scope.recentSince)}, false))
      OR t.updated_at >= ${placeholder(scope.recentSince)}::timestamptz
      OR t.id = (SELECT n.id FROM tasks n, LATERAL (SELECT codorq_try_jsonb(n.metadata_json) AS j) nj
        WHERE n.list_id = ${placeholder(listId)} AND n.status = 'done'
          AND COALESCE(NULLIF(lower(btrim(${text('nj.j', 'namespace')})), ''), ${placeholder(namespace)}) = ${placeholder(namespace)}
        ORDER BY n.updated_at DESC LIMIT 1))`
  return {
    description,
    metadata: `CASE WHEN ${TERMINAL_STATUS_SQL} THEN
        CASE WHEN jsonb_typeof(w.j) = 'object' THEN jsonb_strip_nulls(${fields})::text END
      ELSE t.metadata_json END`,
    join: `LEFT JOIN LATERAL (SELECT codorq_try_jsonb(t.metadata_json) AS j WHERE ${TERMINAL_STATUS_SQL}) w ON true`,
    where,
    dependencyWhere
  }
}

export function getTaskGraph(deps: TaskGraphDeps, listId: string, options: TaskGraphOptions = {}): TaskGraph {
  const list = deps.getTaskList(listId)
  validateListNamespace(deps, list, listId)
  const params: unknown[] = [listId]
  const wake = options.leadWake
    ? leadWakeSql('sqlite', options.leadWake, deps.namespace, listId, (value) => { params.push(value); return '?' })
    : null
  const tasks = deps.adapter.requireSqlite().prepare(
    `
    SELECT
      t.id as id,
      t.list_id as listId,
      t.title as title,
      ${wake ? wake.description : 't.description'} as description,
      t.status as status,
      t.priority as priority,
      t.complexity as complexity,
      t.owner_agent as ownerAgent,
      t.tags as tags,
      t.created_at as createdAt,
      t.updated_at as updatedAt,
      ${wake ? wake.metadata : 't.metadata_json'} as metadataJson,
      t.last_mcp_session_id as lastMcpSessionId,
      t.release_id as releaseId,
      t.release_execution as releaseExecution
    FROM tasks t
    WHERE t.list_id = ?
    ${wake ? wake.where : ''}
    ORDER BY CASE WHEN t.priority = 5 THEN 0 ELSE t.priority END ASC, t.complexity ASC, t.updated_at DESC
    `
  ).all(...params) as TaskRow[]
  const releaseRows = loadReleaseRowsSync(deps, listId)

  const dependencies = deps.adapter.requireSqlite().prepare(
    `
    SELECT
      d.task_id as taskId,
      d.depends_on_task_id as dependsOnTaskId,
      d.dep_type as depType,
      d.created_at as createdAt
    FROM task_dependencies d
    JOIN tasks t ON t.id = d.task_id
    WHERE t.list_id = ?
    ${wake ? wake.dependencyWhere : ''}
    ORDER BY d.created_at ASC
    `
  ).all(listId) as TaskDependencyRecord[]

  return buildGraph(list, tasks, dependencies, deps.namespace, releaseRows)
}

export async function getTaskGraphAsync(deps: TaskGraphDeps, listId: string, options: TaskGraphOptions = {}): Promise<TaskGraph> {
  const core = currentCorePrincipal()
  if (core) {
    if (listId !== `${core.actor.namespace}::workspace-${core.actor.workspaceId}`) throw new CoreAuthError('scope_denied')
    if (deps.adapter.engine !== 'postgres' || options.leadWake) throw new CoreAuthError('policy_denied')
    try { return await readCoreTaskGraph(core, listId) }
    catch (error) {
      if (error instanceof CoreQueryLimitError) throw new CoreQueryLimitError('graph')
      throw error
    }
  }
  if (deps.adapter.engine === 'sqlite') return getTaskGraph(deps, listId, options)

  const pool = deps.adapter.requirePostgres()
  const listResult = await pool.query<TaskListRow>(
    `
    SELECT id, title, agent, project_path as "projectPath", tags,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           metadata_json as "metadataJson"
    FROM task_lists
    WHERE id = $1
    `,
    [listId]
  )
  const list = listResult.rows[0] ? toTaskListRecord(listResult.rows[0]) : null
  validateListNamespace(deps, list, listId)

  const taskParams: unknown[] = [listId]
  const wake = options.leadWake
    ? leadWakeSql('postgres', options.leadWake, deps.namespace, listId, (value) => { taskParams.push(value); return `$${taskParams.length}` })
    : null
  const tasksResult = await pool.query<TaskRow>(
    `
    SELECT t.id, t.list_id as "listId", t.title, ${wake ? wake.description : 't.description'} as description,
           t.status, t.priority, t.complexity, t.owner_agent as "ownerAgent", t.tags,
           to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           ${wake ? wake.metadata : 't.metadata_json'} as "metadataJson", t.last_mcp_session_id as "lastMcpSessionId",
           t.release_id as "releaseId", t.release_execution as "releaseExecution"
    FROM tasks t
    ${wake ? wake.join : ''}
    WHERE t.list_id = $1
    ${wake ? wake.where : ''}
    ORDER BY CASE WHEN t.priority = 5 THEN 0 ELSE t.priority END ASC, t.complexity ASC, t.updated_at DESC
    `,
    taskParams
  )
  const depsResult = await pool.query<TaskDependencyRecord>(
    `
    SELECT d.task_id as "taskId", d.depends_on_task_id as "dependsOnTaskId", d.dep_type as "depType",
           to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt"
    FROM task_dependencies d
    JOIN tasks t ON t.id = d.task_id
    WHERE t.list_id = $1
    ${wake ? wake.dependencyWhere : ''}
    ORDER BY d.created_at ASC
    `,
    [listId]
  )

  const releaseRows = await loadReleaseRowsAsync(deps, listId)
  return buildGraph(list, tasksResult.rows, depsResult.rows, deps.namespace, releaseRows)
}

function coreGraphMetadata(alias: 'l' | 't' | 'p' | 'r' | 'a'): string {
  const metadata = `${alias}.metadata_json::jsonb`
  return `(${alias}.metadata_json IS NULL OR (jsonb_typeof(${metadata}) = 'object'
    AND (NOT (${metadata} ? 'workspaceId') OR ${metadata} -> 'workspaceId' = to_jsonb($2::text))
    AND (NOT (${metadata} ? 'namespace') OR ${metadata} -> 'namespace' = to_jsonb($3::text))))`
}

// Every collection is bounded before crossing the exact credential SQL client.
// Refuse the whole graph on overflow; dropping nodes or edges would change its
// dependency/release meaning. Legacy/native graph profiles remain separate.
async function readCoreTaskGraph(principal: CorePrincipal, listId: string): Promise<TaskGraph> {
  const args = [listId, principal.actor.workspaceId, principal.actor.namespace]
  const ownership = `l.id = $1 AND w.id = $2 AND w.namespace = $3 AND ${coreGraphMetadata('l')}`
  const workspaceJoin = `JOIN workspaces w ON l.id = w.namespace || '::workspace-' || w.id`
  const lists = await boundedCorePostgresRows<TaskListRow>(`/* core_graph_list */
    SELECT l.id, l.title, l.agent, l.project_path AS "projectPath", l.tags,
      to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      to_char(l.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
      l.metadata_json AS "metadataJson"
    FROM task_lists l ${workspaceJoin} WHERE ${ownership}`, args,
  ['id', 'title', 'agent', 'projectPath', 'tags', 'createdAt', 'updatedAt', 'metadataJson'])
  if (lists.length !== 1) throw new CoreAuthError('scope_denied')
  const tasks = await boundedCorePostgresRows<TaskRow & { scopeValid: boolean }>(`/* core_graph_tasks */
    SELECT t.id, t.list_id AS "listId", t.title, t.description, t.status, t.priority, t.complexity,
      t.owner_agent AS "ownerAgent", t.tags,
      to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
      t.metadata_json AS "metadataJson", t.last_mcp_session_id AS "lastMcpSessionId",
      t.release_id AS "releaseId", t.release_execution AS "releaseExecution",
      ${coreGraphMetadata('t')} AS "scopeValid"
    FROM tasks t JOIN task_lists l ON l.id = t.list_id ${workspaceJoin}
    WHERE ${ownership}
    ORDER BY CASE WHEN t.priority = 5 THEN 0 ELSE t.priority END ASC, t.complexity ASC, t.updated_at DESC`, args,
  ['id', 'listId', 'title', 'description', 'status', 'priority', 'complexity', 'ownerAgent', 'tags', 'createdAt', 'updatedAt', 'metadataJson', 'lastMcpSessionId', 'releaseId', 'releaseExecution', 'scopeValid'])
  if (tasks.some(row => row.scopeValid !== true)) throw new CoreAuthError('scope_denied')
  const dependencies = await boundedCorePostgresRows<TaskDependencyRecord & { scopeValid: boolean }>(`/* core_graph_dependencies */
    SELECT d.task_id AS "taskId", d.depends_on_task_id AS "dependsOnTaskId", d.dep_type AS "depType",
      to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      (${coreGraphMetadata('t')} AND ${coreGraphMetadata('p')}) AS "scopeValid"
    FROM task_dependencies d JOIN tasks t ON t.id = d.task_id
      JOIN tasks p ON p.id = d.depends_on_task_id AND p.list_id = t.list_id
      JOIN task_lists l ON l.id = t.list_id ${workspaceJoin}
    WHERE ${ownership}
    ORDER BY d.created_at ASC`, args, ['taskId', 'dependsOnTaskId', 'depType', 'createdAt', 'scopeValid'])
  if (dependencies.some(row => row.scopeValid !== true)) throw new CoreAuthError('scope_denied')
  const releases = await boundedCorePostgresRows<Record<string, unknown>>(`/* core_graph_releases */
    SELECT r.id, r.workspace_id AS "workspaceId", r.name, r.version,
      to_char(r.start_date, 'YYYY-MM-DD') AS "startDate", to_char(r.target_date, 'YYYY-MM-DD') AS "targetDate",
      r.rank, r.state, r.execution_mode AS "executionMode", r.predecessor_release_id AS "predecessorReleaseId", r.revision,
      to_char(r.released_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "releasedAt",
      r.metadata_json AS "metadataJson", ${coreGraphMetadata('r')} AS "scopeValid",
      to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"
    FROM releases r JOIN workspaces w ON w.id = r.workspace_id
      JOIN task_lists l ON l.id = w.namespace || '::workspace-' || w.id
    WHERE ${ownership} ORDER BY r.rank ASC`, args,
  ['id', 'workspaceId', 'name', 'version', 'startDate', 'targetDate', 'rank', 'state', 'executionMode', 'predecessorReleaseId', 'revision', 'releasedAt', 'metadataJson', 'createdAt', 'updatedAt', 'scopeValid'])
  if (releases.some(row => row.scopeValid !== true)) throw new CoreAuthError('scope_denied')
  return buildGraph(toTaskListRecord(lists[0]), tasks, dependencies, principal.actor.namespace, releases.map(toReleaseRecordRow))
}

export type ConcreteWakeTaskKey = { id: string; status: TaskStatus; stageEntryAt?: string }

// The same predicate as agentHasConcreteAutomatedWakeWork over getTaskGraph: tasks in the list and
// namespace, assigned to the agent, in a scheduler-wake status, with no unfinished dependency on
// another task of the same list and namespace. It is evaluated in the database and returns only
// ids and statuses, because the scheduler asks it on every lead wake and materializing the graph
// for it parsed the metadata of every task in the workspace, several gigabytes on a large
// workspace (task 47ba2db7).
const WAKE_STATUSES_SQL = `('ready', 'ready_for_review', 'ready_for_qa', 'changes_required', 'qa_failed', 'tested')`

function sqliteNamespaceMatches(alias: string): string {
  const metadata = `${alias}.metadata_json`
  const raw = `CASE WHEN json_valid(${metadata}) THEN CASE WHEN json_type(${metadata}, '$.namespace') = 'text' THEN json_extract(${metadata}, '$.namespace') END END`
  return `COALESCE(NULLIF(lower(trim(${raw})), ''), @namespace) = @namespace`
}

// codorq_try_jsonb, not ::jsonb: one malformed metadata row must not fail every lead wake.
function postgresNamespaceMatches(alias: string): string {
  const metadata = `codorq_try_jsonb(${alias}.metadata_json)`
  const raw = `CASE WHEN jsonb_typeof(${metadata} -> 'namespace') = 'string' THEN ${metadata} ->> 'namespace' END`
  return `COALESCE(NULLIF(lower(btrim(${raw})), ''), $2) = $2`
}

export async function listConcreteWakeTaskKeysAsync(
  deps: TaskGraphDeps,
  listId: string,
  agentId: string
): Promise<ConcreteWakeTaskKey[]> {
  if (deps.adapter.engine === 'sqlite') {
    const assigned = `CASE WHEN json_valid(t.metadata_json) THEN CASE WHEN json_type(t.metadata_json, '$.assignedAgentId') = 'text' THEN json_extract(t.metadata_json, '$.assignedAgentId') END END`
    return deps.adapter.requireSqlite().prepare(
      `
      SELECT t.id as id, t.status as status,
        CASE WHEN json_valid(t.metadata_json)
          AND json_type(t.metadata_json, '$.execution.lastTransition.to') = 'text'
          AND json_extract(t.metadata_json, '$.execution.lastTransition.to') = t.status
          AND json_type(t.metadata_json, '$.execution.lastTransition.at') = 'text'
          THEN json_extract(t.metadata_json, '$.execution.lastTransition.at') END as stageEntryAt
      FROM tasks t
      WHERE t.list_id = @listId
        AND t.status IN ${WAKE_STATUSES_SQL}
        AND ${assigned} = @agentId
        AND ${sqliteNamespaceMatches('t')}
        AND NOT EXISTS (
          SELECT 1
          FROM task_dependencies d
          JOIN tasks p ON p.id = d.depends_on_task_id
          WHERE d.task_id = t.id
            AND p.list_id = t.list_id
            AND ${dependencyBlocksSql('sqlite')}
            AND ${sqliteNamespaceMatches('p')}
        )
      ORDER BY t.id ASC
      `
    ).all({ listId, agentId, namespace: deps.namespace }) as ConcreteWakeTaskKey[]
  }

  const result = await deps.adapter.requirePostgres().query<ConcreteWakeTaskKey>(
    `
    SELECT t.id as id, t.status as status,
      CASE WHEN jsonb_typeof(codorq_try_jsonb(t.metadata_json) #> '{execution,lastTransition,to}') = 'string'
        AND codorq_try_jsonb(t.metadata_json) #>> '{execution,lastTransition,to}' = t.status
        AND jsonb_typeof(codorq_try_jsonb(t.metadata_json) #> '{execution,lastTransition,at}') = 'string'
        THEN codorq_try_jsonb(t.metadata_json) #>> '{execution,lastTransition,at}' END as "stageEntryAt"
    FROM tasks t
    WHERE t.list_id = $1
      AND t.status IN ${WAKE_STATUSES_SQL}
      AND jsonb_typeof(codorq_try_jsonb(t.metadata_json) -> 'assignedAgentId') = 'string'
      AND codorq_try_jsonb(t.metadata_json) ->> 'assignedAgentId' = $3
      AND ${postgresNamespaceMatches('t')}
      AND NOT EXISTS (
        SELECT 1
        FROM task_dependencies d
        JOIN tasks p ON p.id = d.depends_on_task_id
        WHERE d.task_id = t.id
          AND p.list_id = t.list_id
          AND ${dependencyBlocksSql('postgres')}
          AND ${postgresNamespaceMatches('p')}
      )
    ORDER BY t.id ASC
    `,
    [listId, deps.namespace, agentId]
  )
  return result.rows
}

function workspaceIdFromListId(listId: string): string | undefined {
  const marker = '::workspace-'
  const index = listId.indexOf(marker)
  return index >= 0 ? listId.slice(index + marker.length) : undefined
}

function loadReleaseRowsSync(deps: TaskGraphDeps, listId: string): ReleaseRecord[] {
  const workspaceId = workspaceIdFromListId(listId)
  if (!workspaceId) return []
  const rows = deps.adapter.requireSqlite().prepare(
    `SELECT id, workspace_id as workspaceId, name, version, start_date as startDate, target_date as targetDate,
            rank, state, execution_mode as executionMode, predecessor_release_id as predecessorReleaseId, revision, released_at as releasedAt,
            metadata_json as metadataJson, created_at as createdAt, updated_at as updatedAt
     FROM releases WHERE workspace_id = ? ORDER BY rank ASC`
  ).all(workspaceId) as Array<Record<string, any>>
  return rows.map(toReleaseRecordRow)
}

async function loadReleaseRowsAsync(deps: TaskGraphDeps, listId: string): Promise<ReleaseRecord[]> {
  const workspaceId = workspaceIdFromListId(listId)
  if (!workspaceId) return []
  return listReleaseRowsAsync(deps.adapter, workspaceId)
}

function toReleaseRecordRow(row: Record<string, any>): ReleaseRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    version: row.version || undefined,
    startDate: row.startDate || undefined,
    targetDate: row.targetDate || undefined,
    rank: Number(row.rank),
    state: row.state,
    executionMode: normalizeReleaseExecutionMode(row.executionMode) ?? DEFAULT_RELEASE_EXECUTION_MODE,
    predecessorReleaseId: row.predecessorReleaseId || undefined,
    revision: Number(row.revision),
    releasedAt: row.releasedAt || undefined,
    metadata: parseJsonObject(row.metadataJson ?? null),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

export function getTaskDetail(deps: TaskGraphDeps, taskId: string): TaskGraphNode | null {
  const task = deps.getTaskById(taskId)
  if (!task) return null
  if (namespaceFromMetadata(task.metadata, deps.namespace) !== deps.namespace) return null

  const sqlite = deps.adapter.requireSqlite()
  const dependencyRows = sqlite.prepare(
    `
    SELECT d.depends_on_task_id as dependsOnTaskId
    FROM task_dependencies d
    WHERE d.task_id = ?
    `
  ).all(taskId) as Array<{ dependsOnTaskId: string }>
  const blockedByRows = (sqlite.prepare(
    `
    SELECT d.depends_on_task_id as dependsOnTaskId, p.status as status, d.dep_type as depType, p.metadata_json as metadataJson
    FROM task_dependencies d
    JOIN tasks p ON p.id = d.depends_on_task_id
    WHERE d.task_id = ?
    `
  ).all(taskId) as Array<{ dependsOnTaskId: string; status: TaskStatus; depType: string; metadataJson: string | null }>)
    .map(({ metadataJson, ...row }) => ({ ...row, metadata: parseJsonObject(metadataJson) }))

  return withDeliveryHealth(deps, buildTaskDetail(task, dependencyRows, blockedByRows))
}

export async function getTaskDetailAsync(deps: TaskGraphDeps, taskId: string): Promise<TaskGraphNode | null> {
  if (deps.adapter.engine === 'sqlite') return getTaskDetail(deps, taskId)

  const task = await deps.getTaskByIdAsync(taskId)
  if (!task) return null
  if (namespaceFromMetadata(task.metadata, deps.namespace) !== deps.namespace) return null

  const pool = deps.adapter.requirePostgres()
  const depsResult = await pool.query<{ dependsOnTaskId: string }>(
    `
    SELECT d.depends_on_task_id AS "dependsOnTaskId"
    FROM task_dependencies d
    WHERE d.task_id = $1
    `,
    [taskId]
  )
  const blockedByResult = await pool.query<{ dependsOnTaskId: string; status: TaskStatus; depType: string; metadataJson: string | null }>(
    `
    SELECT d.depends_on_task_id AS "dependsOnTaskId", p.status AS status, d.dep_type AS "depType", p.metadata_json AS "metadataJson"
    FROM task_dependencies d
    JOIN tasks p ON p.id = d.depends_on_task_id
    WHERE d.task_id = $1
    `,
    [taskId]
  )
  const blockedByRows = blockedByResult.rows.map(({ metadataJson, ...row }) => ({ ...row, metadata: parseJsonObject(metadataJson) }))

  return withDeliveryHealthAsync(deps, buildTaskDetail(task, depsResult.rows, blockedByRows))
}

export interface TaskIdLookupCandidate {
  id: string
  listId: string
  title: string
  status: TaskStatus
  priority: number
}

const TASK_ID_LOOKUP_LIMIT = 20

/**
 * Resolves a full task UUID or a prefix of it across every list/workspace in the namespace,
 * unlike getTaskDetail/getTaskByIdAsync's `LIMIT 1` which silently picks one match and hides
 * ambiguity. Used for the operator UI's known-ID lookup (task 5433b877): a pasted/typed task
 * reference is a navigation intent that must not be defeated by the currently loaded list or
 * active triage filters, and an ambiguous prefix must surface its candidates rather than guess.
 */
export function resolveTaskIdCandidates(deps: TaskGraphDeps, idOrPrefix: string): TaskIdLookupCandidate[] {
  const sqlite = deps.adapter.requireSqlite()
  const rows = sqlite.prepare(
    `
    SELECT t.id, t.list_id as listId, t.title, t.status, t.priority, t.metadata_json as metadataJson
    FROM tasks t
    WHERE LOWER(t.id) LIKE LOWER(?) || '%'
    ORDER BY t.created_at DESC
    LIMIT ?
    `
  ).all(idOrPrefix, TASK_ID_LOOKUP_LIMIT * 4) as Array<{
    id: string
    listId: string
    title: string
    status: TaskStatus
    priority: number
    metadataJson: string | null
  }>
  return rows
    .filter((row) => namespaceFromMetadata(parseJsonObject(row.metadataJson), deps.namespace) === deps.namespace)
    .slice(0, TASK_ID_LOOKUP_LIMIT)
    .map((row) => ({ id: row.id, listId: row.listId, title: row.title, status: row.status, priority: row.priority }))
}

export async function resolveTaskIdCandidatesAsync(deps: TaskGraphDeps, idOrPrefix: string): Promise<TaskIdLookupCandidate[]> {
  if (deps.adapter.engine === 'sqlite') return resolveTaskIdCandidates(deps, idOrPrefix)

  const pool = deps.adapter.requirePostgres()
  const result = await pool.query<{
    id: string
    listId: string
    title: string
    status: TaskStatus
    priority: number
    metadataJson: string | null
  }>(
    `
    SELECT t.id, t.list_id AS "listId", t.title, t.status, t.priority, t.metadata_json AS "metadataJson"
    FROM tasks t
    WHERE t.id ILIKE $1 || '%'
    ORDER BY t.created_at DESC
    LIMIT $2
    `,
    [idOrPrefix, TASK_ID_LOOKUP_LIMIT * 4]
  )
  return result.rows
    .filter((row) => namespaceFromMetadata(parseJsonObject(row.metadataJson), deps.namespace) === deps.namespace)
    .slice(0, TASK_ID_LOOKUP_LIMIT)
    .map((row) => ({ id: row.id, listId: row.listId, title: row.title, status: row.status, priority: row.priority }))
}

export interface TaskMetadataHistoryEntry {
  id: number
  eventType: string
  createdAt: string
  actorAgentId: string | null
  source?: string
  fields: Record<string, unknown>
}

/**
 * Reads the archived metadata of one task. This is the audit surface for everything the bounded
 * state contract keeps off the task row: superseded evidence, per-cycle review and fix narrative,
 * correction notes, and routing snapshots.
 */
export async function listTaskMetadataHistoryAsync(
  deps: TaskGraphDeps,
  taskId: string,
  limit = 20
): Promise<TaskMetadataHistoryEntry[]> {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20
  const eventTypes = [TASK_METADATA_HISTORY_EVENT, TASK_METADATA_ARCHIVED_EVENT]
  let rows: { id: number; eventType: string; createdAt: string; actorAgentId: string | null; payloadJson: string | null }[]

  if (deps.adapter.engine === 'postgres') {
    const result = await deps.adapter.requirePostgres().query<{
      id: number; eventType: string; createdAt: string; actorAgentId: string | null; payloadJson: string | null
    }>(
      `
      SELECT
        id,
        event_type as "eventType",
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
        actor_agent_id as "actorAgentId",
        payload_json as "payloadJson"
      FROM task_events
      WHERE task_id = $1 AND event_type = ANY($2)
      ORDER BY id DESC
      LIMIT $3
      `,
      [taskId, eventTypes, safeLimit]
    )
    rows = result.rows
  } else {
    rows = deps.adapter.requireSqlite().prepare(
      `
      SELECT
        id,
        event_type as eventType,
        created_at as createdAt,
        actor_agent_id as actorAgentId,
        payload_json as payloadJson
      FROM task_events
      WHERE task_id = ? AND event_type IN (?, ?)
      ORDER BY id DESC
      LIMIT ?
      `
    ).all(taskId, eventTypes[0], eventTypes[1], safeLimit) as typeof rows
  }

  return rows.map((row) => {
    const payload = parseJsonObject(row.payloadJson) || {}
    const fields = payload.fields && typeof payload.fields === 'object' && !Array.isArray(payload.fields)
      ? payload.fields as Record<string, unknown>
      : {}
    return {
      id: row.id,
      eventType: row.eventType,
      createdAt: row.createdAt,
      actorAgentId: row.actorAgentId,
      source: typeof payload.source === 'string' ? payload.source : undefined,
      fields
    }
  })
}

export function listTaskEvents(deps: TaskGraphDeps, listId: string, limit = 100): TaskEventRecord[] {
  const list = deps.getTaskList(listId)
  validateListNamespace(deps, list, listId)
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
  const rows = deps.adapter.requireSqlite().prepare(
    `
    SELECT
      id,
      list_id as listId,
      task_id as taskId,
      event_type as eventType,
      actor_agent as actorAgent,
      actor_agent_id as actorAgentId,
      payload_json as payloadJson,
      created_at as createdAt
    FROM task_events
    WHERE list_id = ?
    ORDER BY id DESC
    LIMIT ?
    `
  ).all(listId, safeLimit) as TaskEventRow[]

  const out = rows.map((row) => toTaskEventRecord(row, row.actorAgentId ? deps.getAgentInstanceById(row.actorAgentId) : null))
  deps.logEvent({
    action: 'read',
    entity: 'task_events',
    entityId: listId,
    metadata: { listId, limit: safeLimit, resultCount: out.length }
  })
  return out
}

export async function listTaskEventsAsync(deps: TaskGraphDeps, listId: string, limit = 100): Promise<TaskEventRecord[]> {
  if (deps.adapter.engine === 'sqlite') return listTaskEvents(deps, listId, limit)

  const list = await deps.getTaskListAsync(listId)
  validateListNamespace(deps, list, listId)
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
  const pool = deps.adapter.requirePostgres()
  const result = await pool.query<TaskEventRow>(
    `
    SELECT
      id,
      list_id as "listId",
      task_id as "taskId",
      event_type as "eventType",
      actor_agent as "actorAgent",
      actor_agent_id as "actorAgentId",
      payload_json as "payloadJson",
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt"
    FROM task_events
    WHERE list_id = $1
    ORDER BY id DESC
    LIMIT $2
    `,
    [listId, safeLimit]
  )

  const agentIds = Array.from(new Set(result.rows.map((row) => row.actorAgentId).filter((value): value is string => Boolean(value))))
  const actorById = new Map<string, AgentInstanceRecord | null>()
  await Promise.all(agentIds.map(async (agentId) => {
    actorById.set(agentId, await deps.getAgentInstanceByIdAsync(agentId))
  }))

  const out = result.rows.map((row) => {
    const actor = row.actorAgentId ? actorById.get(row.actorAgentId) || null : null
    return toTaskEventRecord(row, actor)
  })
  deps.logEvent({
    action: 'read',
    entity: 'task_events',
    entityId: listId,
    metadata: { listId, limit: safeLimit, resultCount: out.length }
  })
  return out
}

/** All events of one task, newest first, with actor identity resolved like the list-scoped reader. */
export async function listTaskEventsForTaskAsync(deps: TaskGraphDeps, taskId: string, limit = 500): Promise<TaskEventRecord[]> {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 500
  let rows: TaskEventRow[]
  if (deps.adapter.engine === 'postgres') {
    const result = await deps.adapter.requirePostgres().query<TaskEventRow>(
      `
      SELECT
        id,
        list_id as "listId",
        task_id as "taskId",
        event_type as "eventType",
        actor_agent as "actorAgent",
        actor_agent_id as "actorAgentId",
        payload_json as "payloadJson",
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt"
      FROM task_events
      WHERE task_id = $1
      ORDER BY id DESC
      LIMIT $2
      `,
      [taskId, safeLimit]
    )
    rows = result.rows
  } else {
    rows = deps.adapter.requireSqlite().prepare(
      `
      SELECT
        id,
        list_id as listId,
        task_id as taskId,
        event_type as eventType,
        actor_agent as actorAgent,
        actor_agent_id as actorAgentId,
        payload_json as payloadJson,
        created_at as createdAt
      FROM task_events
      WHERE task_id = ?
      ORDER BY id DESC
      LIMIT ?
      `
    ).all(taskId, safeLimit) as TaskEventRow[]
  }

  const agentIds = Array.from(new Set(rows.map((row) => row.actorAgentId).filter((value): value is string => Boolean(value))))
  const actorById = new Map<string, AgentInstanceRecord | null>()
  await Promise.all(agentIds.map(async (agentId) => {
    actorById.set(agentId, await deps.getAgentInstanceByIdAsync(agentId))
  }))
  return rows.map((row) => toTaskEventRecord(row, row.actorAgentId ? actorById.get(row.actorAgentId) || null : null))
}

function validateDependencyTasks(deps: TaskGraphDeps, task: TaskRecord, dependsOnTask: TaskRecord): void {
  if (task.listId !== dependsOnTask.listId) {
    throw new Error('Dependencies must stay within the same task list.')
  }
  const taskNamespace = namespaceFromMetadata(task.metadata, deps.namespace)
  const parentNamespace = namespaceFromMetadata(dependsOnTask.metadata, deps.namespace)
  if (taskNamespace !== deps.namespace || parentNamespace !== deps.namespace) {
    throw new Error('Task dependency namespace mismatch.')
  }
}

function findDependencyCyclePath(deps: TaskGraphDeps, taskId: string, dependsOnTaskId: string): string[] | null {
  const visited = new Set<string>()
  const queue: Array<{ id: string; path: string[] }> = [{ id: dependsOnTaskId, path: [dependsOnTaskId] }]
  while (queue.length > 0) {
    const current = queue.pop()!
    if (current.id === taskId) return current.path
    if (visited.has(current.id)) continue
    visited.add(current.id)
    const dependencyRows = deps.adapter.requireSqlite()
      .prepare('SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?')
      .all(current.id) as Array<{ depends_on_task_id: string }>
    for (const dep of dependencyRows) {
      queue.push({ id: dep.depends_on_task_id, path: [...current.path, dep.depends_on_task_id] })
    }
  }
  return null
}

async function findDependencyCyclePathAsync(deps: TaskGraphDeps, taskId: string, dependsOnTaskId: string): Promise<string[] | null> {
  if (deps.adapter.engine === 'sqlite') return findDependencyCyclePath(deps, taskId, dependsOnTaskId)

  const pool = deps.adapter.requirePostgres()
  const visited = new Set<string>()
  const queue: Array<{ id: string; path: string[] }> = [{ id: dependsOnTaskId, path: [dependsOnTaskId] }]
  while (queue.length > 0) {
    const current = queue.pop()!
    if (current.id === taskId) return current.path
    if (visited.has(current.id)) continue
    visited.add(current.id)
    const result = await pool.query<{ dependsOnTaskId: string }>(
      `
      SELECT depends_on_task_id as "dependsOnTaskId"
      FROM task_dependencies
      WHERE task_id = $1
      `,
      [current.id]
    )
    for (const dep of result.rows) {
      queue.push({ id: dep.dependsOnTaskId, path: [...current.path, dep.dependsOnTaskId] })
    }
  }
  return null
}

function validateListNamespace(deps: TaskGraphDeps, list: TaskListRecord | null, listId: string): void {
  if (!list) return
  const listNamespace = namespaceFromMetadata(list.metadata, deps.namespace)
  if (listNamespace !== deps.namespace) {
    throw new Error(`Task list namespace mismatch: ${listId}`)
  }
}

function buildGraph(
  list: TaskListRecord | null,
  taskRows: TaskRow[],
  dependencyRows: TaskDependencyRecord[],
  namespace: string,
  releaseRows: ReleaseRecord[] = []
): TaskGraph {
  const releasesById: Record<string, ReleaseRecord> = {}
  for (const release of releaseRows) releasesById[release.id] = release
  const taskById = new Map<string, TaskRecord>()
  const dependsOnMap = new Map<string, string[]>()
  const blockedByMap = new Map<string, string[]>()
  const filteredTasks = taskRows
    .map((row) => toTaskRecord(row))
    .filter((task) => namespaceFromMetadata(task.metadata, namespace) === namespace)
  const taskIds = new Set(filteredTasks.map((task) => task.id))

  for (const task of filteredTasks) {
    taskById.set(task.id, task)
    dependsOnMap.set(task.id, [])
    blockedByMap.set(task.id, [])
  }
  for (const dep of dependencyRows) {
    if (!taskIds.has(dep.taskId) || !taskIds.has(dep.dependsOnTaskId)) continue
    const parents = dependsOnMap.get(dep.taskId)
    if (parents) parents.push(dep.dependsOnTaskId)
    const parentTask = taskById.get(dep.dependsOnTaskId)
    if (!parentTask || isDependencySatisfied(dep.depType, parentTask)) continue
    const blockers = blockedByMap.get(dep.taskId)
    if (blockers) blockers.push(dep.dependsOnTaskId)
  }

  return {
    list,
    tasks: [...taskById.values()].map((task) => {
      const blockedBy = blockedByMap.get(task.id) || []
      return {
        ...task,
        dependsOn: dependsOnMap.get(task.id) || [],
        blockedBy,
        isReady:
          !isTerminalTaskStatus(task.status) &&
          (task.status === 'ready' || task.status === 'blocked') &&
          blockedBy.length === 0,
        releaseId: task.releaseId ?? null,
        releaseState: task.releaseId ? (releasesById[task.releaseId]?.state ?? null) : null,
        releaseExecution: task.releaseExecution ?? null,
        releaseExecutionMode: task.releaseId ? (releasesById[task.releaseId]?.executionMode ?? null) : null,
        // Derived on read rather than persisted, so the reason can never go stale against the
        // release policy it explains.
        releaseDispatch: task.status !== 'ready'
          ? { eligible: true }
          : evaluateReleaseDispatchPolicy({
              executionMode: task.releaseId ? (releasesById[task.releaseId]?.executionMode ?? null) : null,
              taskReleaseExecution: task.releaseExecution ?? null
            })
      }
    }),
    dependencies: dependencyRows.filter((dep) => taskIds.has(dep.taskId) && taskIds.has(dep.dependsOnTaskId)),
    releases: releaseRows,
    releasesById
  }
}

function buildTaskDetail(
  task: TaskRecord,
  dependencyRows: Array<{ dependsOnTaskId: string }>,
  blockedByRows: Array<{ dependsOnTaskId: string; status: TaskStatus; depType?: string; metadata?: Record<string, unknown> | null }>
): TaskGraphNode {
  const dependsOn = dependencyRows.map((row) => row.dependsOnTaskId)
  const blockedBy = blockedByRows
    .filter((row) => !isDependencySatisfied(row.depType, row))
    .map((row) => row.dependsOnTaskId)

  return {
    ...task,
    dependsOn,
    blockedBy,
    isReady:
      !isTerminalTaskStatus(task.status) &&
      (task.status === 'ready' || task.status === 'blocked') &&
      blockedBy.length === 0
  }
}

function withDeliveryHealth(deps: TaskGraphDeps, taskDetail: TaskGraphNode): TaskGraphNode {
  if (taskDetail.metadata?.delivery) {
    const graph = getTaskGraph(deps, taskDetail.listId)
    const delivery = taskDetail.metadata.delivery as any
    delivery.healthSnapshot = deps.computeDeliveryHealthSnapshot(taskDetail, graph)
  }
  return taskDetail
}

async function withDeliveryHealthAsync(deps: TaskGraphDeps, taskDetail: TaskGraphNode): Promise<TaskGraphNode> {
  if (taskDetail.metadata?.delivery) {
    const graph = await getTaskGraphAsync(deps, taskDetail.listId)
    const delivery = taskDetail.metadata.delivery as any
    delivery.healthSnapshot = deps.computeDeliveryHealthSnapshot(taskDetail, graph)
  }
  return taskDetail
}

function toTaskRecord(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    listId: row.listId,
    title: row.title,
    description: row.description || undefined,
    status: TaskStatusSchema.parse(row.status),
    priority: row.priority,
    complexity: row.complexity,
    ownerAgent: row.ownerAgent || undefined,
    tags: row.tags ? row.tags.split(',') : [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    metadata: parseJsonObject(row.metadataJson),
    lastMcpSessionId: row.lastMcpSessionId || undefined,
    releaseId: row.releaseId ?? null,
    releaseExecution: normalizeTaskReleaseExecution(row.releaseExecution)
  }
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

function toTaskEventRecord(row: TaskEventRow, actor: AgentInstanceRecord | null): TaskEventRecord {
  return {
    id: row.id,
    listId: row.listId,
    taskId: row.taskId || undefined,
    eventType: row.eventType,
    actorAgent: row.actorAgent || undefined,
    actorAgentId: row.actorAgentId || undefined,
    actorAgentDisplayName: actor?.displayName || undefined,
    actorAgentRoles: actor?.roles || undefined,
    actorAgentLabel: formatTaskEventActorLabel(actor, row.actorAgent || undefined, row.actorAgentId || undefined),
    payload: parseJsonObject(row.payloadJson),
    createdAt: row.createdAt
  }
}

function namespaceFromMetadata(metadata: Record<string, unknown> | undefined, fallback: string): string {
  const raw = metadata?.namespace
  if (typeof raw !== 'string') return fallback
  const normalized = raw.trim().toLowerCase()
  return normalized || fallback
}

/** Complete, compact lifecycle history for optional UI metrics. Scheduler metadata is excluded in SQL.
 * Never reuse the bounded recent-event feed to estimate first attempts or cycle starts. */
export async function listTaskMetricEventsAsync(deps: TaskGraphDeps, listId: string, asOf: string): Promise<MetricEvent[]> {
  const list = await deps.getTaskListAsync(listId)
  validateListNamespace(deps, list, listId)
  let rows: Array<{ id: number; taskId: string; eventType: string; createdAt: string; payloadJson: string }>
  if (deps.adapter.engine === 'sqlite') {
    rows = deps.adapter.requireSqlite().prepare(`
      SELECT id, task_id AS taskId, event_type AS eventType, created_at AS createdAt, payload_json AS payloadJson
      FROM task_events WHERE list_id = ? AND created_at <= ?
      AND (event_type = 'task_created' OR (event_type = 'task_updated' AND json_type(payload_json, '$.status') = 'object' AND json_extract(payload_json, '$.status.from') <> json_extract(payload_json, '$.status.to')))
      ORDER BY id
    `).all(listId, asOf) as typeof rows
  } else {
    const result = await deps.adapter.requirePostgres().query<typeof rows[number]>(`
      SELECT id, task_id AS "taskId", event_type AS "eventType",
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
        payload_json AS "payloadJson"
      FROM task_events WHERE list_id = $1 AND created_at <= $2
      AND (event_type = 'task_created' OR (event_type = 'task_updated' AND jsonb_typeof(payload_json::jsonb -> 'status') = 'object' AND payload_json::jsonb -> 'status' ->> 'from' <> payload_json::jsonb -> 'status' ->> 'to'))
      ORDER BY id
    `, [listId, asOf])
    rows = result.rows
  }
  return rows.map((row) => {
    const payload = parseJsonObject(row.payloadJson)
    return { id: Number(row.id), taskId: row.taskId, eventType: row.eventType, createdAt: row.createdAt,
      payload: { status: payload?.status } }
  })
}
