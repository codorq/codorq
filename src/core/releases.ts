import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { StorageAdapter } from '../db/adapter.js'
import { AGENT_ACTIVE_WORK_STATUSES, isTerminalTaskStatus } from '../tasks/status.js'
import { readStringValue, parseJsonObject } from './metadata-utils.js'
import type { TaskGraph, TaskGraphNode, TaskRecord } from './task-record-types.js'

// Storage and API slice of docs/plans/RELEASE_PLANNING_V1.md (contract b2beb05, task ba0fe7bc).
// Sections implemented here: 3 (entities), 4 (membership root and invariant), 5.1/5.4 (mutations),
// 8 (progress). The activation gate for new execution claims (section 6) is the scheduler slice
// and is deliberately absent; only the release_update side effect of 6.4 lives here.

export const RELEASE_STATES = ['planned', 'active', 'released', 'cancelled'] as const
export type ReleaseState = (typeof RELEASE_STATES)[number]

const RELEASE_TRANSITIONS: Record<ReleaseState, ReleaseState[]> = {
  planned: ['active', 'cancelled'],
  active: ['released', 'planned', 'cancelled'],
  released: [],
  cancelled: []
}

// Execution policy is stored explicitly and is independent of lifecycle state: a `planned`
// release may run in `selective` while an `active` one sits in `planning_only`. Dispatch
// eligibility reads this column and never the lifecycle state (contract RELEASE_PLANNING_V1 §6).
export const RELEASE_EXECUTION_MODES = ['planning_only', 'selective', 'open'] as const
export type ReleaseExecutionMode = (typeof RELEASE_EXECUTION_MODES)[number]

export const TASK_RELEASE_EXECUTIONS = ['inherit', 'allow_early', 'hold'] as const
export type TaskReleaseExecution = (typeof TASK_RELEASE_EXECUTIONS)[number]

export const DEFAULT_RELEASE_EXECUTION_MODE: ReleaseExecutionMode = 'planning_only'
export const DEFAULT_TASK_RELEASE_EXECUTION: TaskReleaseExecution = 'inherit'

// The execution mode a state transition implies when the caller does not name one. Applied once,
// as an explicit audited write, so the stored policy stays the single source of dispatch truth.
const STATE_IMPLIED_EXECUTION_MODE: Record<ReleaseState, ReleaseExecutionMode> = {
  planned: 'planning_only',
  active: 'open',
  released: 'planning_only',
  cancelled: 'planning_only'
}

export function impliedExecutionModeForState(state: ReleaseState): ReleaseExecutionMode {
  return STATE_IMPLIED_EXECUTION_MODE[state]
}

export const RELEASE_DISPATCH_REASONS = [
  'release_planning_only',
  'release_selective_not_opted',
  'release_task_held'
] as const
export type ReleaseDispatchReason = (typeof RELEASE_DISPATCH_REASONS)[number]

export interface ReleaseDispatchPolicyDecision {
  eligible: boolean
  reasonCode?: ReleaseDispatchReason
  detail?: string
}

export function normalizeReleaseExecutionMode(value: unknown): ReleaseExecutionMode | null {
  return RELEASE_EXECUTION_MODES.includes(value as ReleaseExecutionMode) ? (value as ReleaseExecutionMode) : null
}

export function normalizeTaskReleaseExecution(value: unknown): TaskReleaseExecution | null {
  return TASK_RELEASE_EXECUTIONS.includes(value as TaskReleaseExecution) ? (value as TaskReleaseExecution) : null
}

/**
 * The complete release execution matrix, and the only place it is decided.
 *
 *                     inherit        allow_early     hold
 *   planning_only     denied         denied          denied
 *   selective         denied         ALLOWED         denied
 *   open              ALLOWED        ALLOWED         denied
 *
 * A task outside every release (no executionMode) dispatches unless it is held: `hold` keeps any
 * task out of dispatch, which is what it is set for (task 509ae8be). This gate governs release
 * policy alone: callers apply it in addition to dependencies, status, role/capability matching,
 * separation of duties, workspace pause/drain, family policy and claim safety, never instead of
 * them, so `allow_early` can cross this gate and nothing else.
 */
const TASK_HELD: ReleaseDispatchPolicyDecision = {
  eligible: false,
  reasonCode: 'release_task_held',
  detail: 'Task is explicitly held (releaseExecution: hold); clear the hold to let it dispatch.'
}

export function evaluateReleaseDispatchPolicy(input: {
  executionMode?: ReleaseExecutionMode | string | null
  taskReleaseExecution?: TaskReleaseExecution | string | null
}): ReleaseDispatchPolicyDecision {
  const mode = normalizeReleaseExecutionMode(input.executionMode)
  const setting = normalizeTaskReleaseExecution(input.taskReleaseExecution) ?? DEFAULT_TASK_RELEASE_EXECUTION
  if (mode === null) return setting === 'hold' ? TASK_HELD : { eligible: true }
  if (mode === 'planning_only') {
    return {
      eligible: false,
      reasonCode: 'release_planning_only',
      detail: 'Release is in planning_only; no release task dispatches until its execution mode changes.'
    }
  }
  if (setting === 'hold') return TASK_HELD
  if (mode === 'selective' && setting !== 'allow_early') {
    return {
      eligible: false,
      reasonCode: 'release_selective_not_opted',
      detail: 'Release is in selective mode; only tasks marked allow_early dispatch.'
    }
  }
  return { eligible: true }
}

/**
 * The same matrix as `evaluateReleaseDispatchPolicy`, expressed once for SQL so the ready-task
 * queries can filter in the database instead of spending their LIMIT on held rows. Defined here,
 * beside the function it mirrors, and pinned to it by an exhaustive parity test.
 *
 * Expects the tasks table aliased `t` and a LEFT JOIN of releases aliased `r`.
 */
export const RELEASE_DISPATCH_SQL_PREDICATE = `(
      (t.release_id IS NULL AND COALESCE(t.release_execution, 'inherit') <> 'hold')
      OR (r.execution_mode = 'open' AND COALESCE(t.release_execution, 'inherit') <> 'hold')
      OR (r.execution_mode = 'selective' AND COALESCE(t.release_execution, 'inherit') = 'allow_early')
    )`

// Waiting-stage claims honor an explicit hold; release mode gates only the initial ready claim.
// Kept in SQL as well so a policy change cannot race an automatic task-state write.
export const RELEASE_CLAIM_SQL_PREDICATE = `(
  (t.status = 'ready' AND ${RELEASE_DISPATCH_SQL_PREDICATE})
  OR (t.status IN ('changes_required', 'qa_failed', 'ready_for_review', 'ready_for_qa', 'tested')
      AND COALESCE(t.release_execution, 'inherit') <> 'hold')
  OR t.status NOT IN ('ready', 'changes_required', 'qa_failed', 'ready_for_review', 'ready_for_qa', 'tested')
)`

export const ROOT_WALK_MAX_DEPTH = 8

export interface ReleaseRecord {
  id: string
  workspaceId: string
  name: string
  version?: string
  startDate?: string
  targetDate?: string
  rank: number
  state: ReleaseState
  executionMode: ReleaseExecutionMode
  predecessorReleaseId?: string
  revision: number
  releasedAt?: string
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface ReleaseProgress {
  leafTotal: number
  leafDone: number
  // QA-passed work awaiting integration; counted apart from leafDone (task f83b1e7b).
  leafTested: number
  leafActive: number
  leafBlocked: number
  summaries: number
  standalone: number
}

export type ReleaseWithProgress = ReleaseRecord & { progress: ReleaseProgress }

export type ReleaseErrorCode =
  | 'scope_mismatch'
  | 'RELEASE_NOT_ACTIVE'
  | 'RELEASE_NOT_FOUND'
  | 'RELEASE_NAME_TAKEN'
  | 'RELEASE_PREDECESSOR_CYCLE'
  | 'RELEASE_CROSS_WORKSPACE'
  | 'RELEASE_REVISION_CONFLICT'
  | 'RELEASE_INVALID_TRANSITION'
  | 'RELEASE_ALREADY_ACTIVE'
  | 'RELEASE_REORDER_INCOMPLETE'
  | 'RELEASE_SCOPE_LOCKED'
  | 'CHILD_RELEASE_DIVERGENCE'
  | 'ROOT_UNRESOLVABLE'
  | 'RELEASE_MEMBERSHIP_CONFLICT'
  | 'RELEASE_MOVE_ACTIVE_WORK'
  | 'TASK_NOT_FOUND'
  | 'WORKSPACE_NOT_FOUND'

export class ReleaseError extends Error {
  constructor(readonly code: ReleaseErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ReleaseError'
  }
}

export interface ReleasesDeps {
  getAdapter(): StorageAdapter
  namespace: string
  getTaskGraphAsync(listId: string): Promise<TaskGraph>
  workspaceExistsAsync(workspaceId: string): Promise<boolean>
  insertTaskEventAsync(
    listId: string,
    taskId: string | undefined,
    eventType: string,
    actorAgent?: string,
    payload?: Record<string, unknown>,
    actorAgentId?: string,
    client?: PoolClient
  ): Promise<void>
  invalidateCaches?(workspaceId: string): void
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')

export const ReleaseCreateInputSchema = z.object({
  workspaceId: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  version: z.string().trim().max(64).optional(),
  startDate: isoDate.optional(),
  targetDate: isoDate.optional(),
  predecessorReleaseId: z.string().min(1).optional(),
  rank: z.number().int().positive().optional(),
  executionMode: z.enum(RELEASE_EXECUTION_MODES).optional(),
  actorAgent: z.string().optional(),
  actorAgentId: z.string().min(1).optional()
})

export const ReleaseUpdateInputSchema = z.object({
  releaseId: z.string().min(1),
  expectedRevision: z.number().int().positive(),
  name: z.string().trim().min(1).max(120).optional(),
  version: z.string().trim().max(64).nullable().optional(),
  startDate: isoDate.nullable().optional(),
  targetDate: isoDate.nullable().optional(),
  predecessorReleaseId: z.string().min(1).nullable().optional(),
  state: z.enum(RELEASE_STATES).optional(),
  executionMode: z.enum(RELEASE_EXECUTION_MODES).optional(),
  allowParallel: z.boolean().optional(),
  actorAgent: z.string().optional(),
  actorAgentId: z.string().min(1).optional()
})

export const ReleaseReorderInputSchema = z.object({
  workspaceId: z.string().min(1),
  orderedReleaseIds: z.array(z.string().min(1)).min(1),
  expectedRevisions: z.record(z.string(), z.number().int().positive()),
  actorAgent: z.string().optional(),
  actorAgentId: z.string().min(1).optional()
})

export const ReleaseListInputSchema = z.object({
  workspaceId: z.string().min(1),
  includeCancelled: z.boolean().optional()
})

export const ReleaseGetInputSchema = z.object({
  releaseId: z.string().min(1)
})

export const TaskReleaseMoveInputSchema = z.object({
  workspaceId: z.string().min(1),
  targetReleaseId: z.string().min(1).nullable(),
  items: z.array(z.object({
    taskId: z.string().min(1),
    expectedUpdatedAt: z.string().min(1)
  })).min(1).max(200),
  acknowledgeActiveWork: z.boolean().optional(),
  actorAgent: z.string().optional(),
  actorAgentId: z.string().min(1).optional()
})

export type ReleaseCreateInput = z.infer<typeof ReleaseCreateInputSchema>
export type ReleaseUpdateInput = z.infer<typeof ReleaseUpdateInputSchema>
export type ReleaseReorderInput = z.infer<typeof ReleaseReorderInputSchema>
export type TaskReleaseMoveInput = z.infer<typeof TaskReleaseMoveInputSchema>

export interface TaskReleaseMoveReceipt {
  ok: true
  workspaceId: string
  targetReleaseId: string | null
  batchId: string
  moved: Array<{ taskId: string; rootTaskId: string; fromReleaseId: string | null; updatedAt: string }>
  activeWorkAcknowledged: string[]
}

export function workspaceTaskListId(namespace: string, workspaceId: string): string {
  return `${namespace}::workspace-${workspaceId}`
}

// ---------------------------------------------------------------------------------------------
// Membership root (contract 4.1): fixed point of the one-hop parent resolution, bounded.
// ---------------------------------------------------------------------------------------------

export function parentOf(task: Pick<TaskRecord, 'id' | 'metadata'>, taskById: Map<string, TaskGraphNode>): string | undefined {
  const metadata = task.metadata || {}
  const candidate =
    readStringValue(metadata.parentSummaryTaskId) ||
    readStringValue(metadata.summaryTaskId) ||
    readStringValue(metadata.parentTaskId)
  if (!candidate || candidate === task.id) return undefined
  return taskById.has(candidate) ? candidate : undefined
}

export interface RootResolution {
  rootId: string
  depth: number
  unresolvable?: 'depth_cap' | 'cycle'
  path: string[]
}

export function resolveMembershipRoot(taskId: string, taskById: Map<string, TaskGraphNode>): RootResolution {
  const path = [taskId]
  const seen = new Set<string>([taskId])
  let current = taskById.get(taskId)
  if (!current) return { rootId: taskId, depth: 0, path }
  for (let depth = 0; depth < ROOT_WALK_MAX_DEPTH; depth++) {
    const parentId = parentOf(current, taskById)
    if (!parentId) return { rootId: current.id, depth, path }
    if (seen.has(parentId)) return { rootId: current.id, depth, unresolvable: 'cycle', path: [...path, parentId] }
    seen.add(parentId)
    path.push(parentId)
    current = taskById.get(parentId)!
  }
  return parentOf(current, taskById)
    ? { rootId: current.id, depth: ROOT_WALK_MAX_DEPTH, unresolvable: 'depth_cap', path }
    : { rootId: current.id, depth: ROOT_WALK_MAX_DEPTH, path }
}

export function graphTaskIndex(graph: TaskGraph): Map<string, TaskGraphNode> {
  return new Map(graph.tasks.map((task) => [task.id, task]))
}

/** Every task whose resolved root is `rootId`, the root included. Unresolvable tasks are reported separately. */
export function computeSubtree(rootId: string, taskById: Map<string, TaskGraphNode>): { members: string[]; unresolvable: RootResolution[] } {
  const members: string[] = []
  const unresolvable: RootResolution[] = []
  for (const task of taskById.values()) {
    const resolution = resolveMembershipRoot(task.id, taskById)
    if (resolution.unresolvable) {
      if (resolution.path.includes(rootId)) unresolvable.push(resolution)
      continue
    }
    if (resolution.rootId === rootId) members.push(task.id)
  }
  return { members: members.sort(), unresolvable }
}

// ---------------------------------------------------------------------------------------------
// Progress (contract 8): executable leaves counted once.
// ---------------------------------------------------------------------------------------------

export function computeReleaseProgress(graph: TaskGraph, releaseId: string | null): ReleaseProgress {
  const taskById = graphTaskIndex(graph)
  const parentIds = new Set<string>()
  for (const task of graph.tasks) {
    const parentId = parentOf(task, taskById)
    if (parentId) parentIds.add(parentId)
  }
  const members = graph.tasks.filter((task) => (task.releaseId ?? null) === releaseId)
  const progress: ReleaseProgress = { leafTotal: 0, leafDone: 0, leafTested: 0, leafActive: 0, leafBlocked: 0, summaries: 0, standalone: 0 }
  for (const task of members) {
    const isContainer =
      parentIds.has(task.id) ||
      task.metadata?.isSummaryTask === true ||
      Boolean(task.metadata?.delivery)
    if (isContainer) {
      progress.summaries += 1
      continue
    }
    if (task.status === 'cancelled') continue
    progress.leafTotal += 1
    if (!parentOf(task, taskById)) progress.standalone += 1
    if (task.status === 'done') progress.leafDone += 1
    else if (task.status === 'tested') progress.leafTested += 1
    else if ((AGENT_ACTIVE_WORK_STATUSES as readonly string[]).includes(task.status)) progress.leafActive += 1
    if (task.status === 'blocked' || task.blockedBy.length > 0) progress.leafBlocked += 1
  }
  return progress
}

// ---------------------------------------------------------------------------------------------
// Engine-neutral transaction helper. SQL is written with $n placeholders in strictly increasing
// order; on SQLite they are rewritten to ? so both engines execute the same statement text.
// ---------------------------------------------------------------------------------------------

type Row = Record<string, any>

class ReleaseTx {
  private constructor(
    readonly engine: 'postgres' | 'sqlite',
    private readonly client: PoolClient | null,
    private readonly sqlite: any | null
  ) {}

  static async begin(adapter: StorageAdapter): Promise<ReleaseTx> {
    if (adapter.engine === 'postgres') {
      const client = await adapter.requirePostgres().connect()
      await client.query('BEGIN')
      return new ReleaseTx('postgres', client, null)
    }
    const sqlite = adapter.requireSqlite()
    sqlite.exec('BEGIN IMMEDIATE')
    return new ReleaseTx('sqlite', null, sqlite)
  }

  get pgClient(): PoolClient | undefined {
    return this.client ?? undefined
  }

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (this.engine === 'postgres') {
      const result = await this.client!.query(sql, params)
      return result.rows as T[]
    }
    const text = sql.replace(/\$\d+/g, '?')
    const statement = this.sqlite!.prepare(text)
    if (/^\s*(select|with)\b/i.test(text) || /\breturning\b/i.test(text)) return statement.all(...params) as T[]
    statement.run(...params)
    return []
  }

  lockForUpdate(): string {
    return this.engine === 'postgres' ? ' FOR UPDATE' : ''
  }

  lockForShare(): string {
    return this.engine === 'postgres' ? ' FOR SHARE' : ''
  }

  async commit(): Promise<void> {
    if (this.engine === 'postgres') {
      try {
        await this.client!.query('COMMIT')
      } finally {
        this.client!.release()
      }
      return
    }
    this.sqlite!.exec('COMMIT')
  }

  async rollback(): Promise<void> {
    if (this.engine === 'postgres') {
      let broken = false
      try {
        await this.client!.query('ROLLBACK')
      } catch {
        broken = true
      } finally {
        this.client!.release(broken)
      }
      return
    }
    try {
      this.sqlite!.exec('ROLLBACK')
    } catch {
      // nothing to roll back
    }
  }
}

async function withTx<T>(adapter: StorageAdapter, fn: (tx: ReleaseTx) => Promise<T>): Promise<T> {
  const tx = await ReleaseTx.begin(adapter)
  try {
    const out = await fn(tx)
    await tx.commit()
    return out
  } catch (error) {
    await tx.rollback()
    throw error
  }
}

const RELEASE_COLUMNS_PG = `
  id, workspace_id as "workspaceId", name, version,
  to_char(start_date, 'YYYY-MM-DD') as "startDate",
  to_char(target_date, 'YYYY-MM-DD') as "targetDate",
  rank, state, execution_mode as "executionMode", predecessor_release_id as "predecessorReleaseId", revision,
  to_char(released_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "releasedAt",
  metadata_json as "metadataJson",
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"`

const RELEASE_COLUMNS_SQLITE = `
  id, workspace_id as workspaceId, name, version, start_date as startDate, target_date as targetDate,
  rank, state, execution_mode as executionMode, predecessor_release_id as predecessorReleaseId, revision, released_at as releasedAt,
  metadata_json as metadataJson, created_at as createdAt, updated_at as updatedAt`

function releaseColumns(engine: 'postgres' | 'sqlite'): string {
  return engine === 'postgres' ? RELEASE_COLUMNS_PG : RELEASE_COLUMNS_SQLITE
}

function toReleaseRecord(row: Row): ReleaseRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    version: row.version || undefined,
    startDate: row.startDate || undefined,
    targetDate: row.targetDate || undefined,
    rank: Number(row.rank),
    state: row.state as ReleaseState,
    executionMode: normalizeReleaseExecutionMode(row.executionMode) ?? DEFAULT_RELEASE_EXECUTION_MODE,
    predecessorReleaseId: row.predecessorReleaseId || undefined,
    revision: Number(row.revision),
    releasedAt: row.releasedAt || undefined,
    metadata: parseJsonObject(row.metadataJson ?? null),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

async function loadRelease(tx: ReleaseTx, releaseId: string, lock: '' | 'share' | 'update' = ''): Promise<ReleaseRecord | null> {
  const suffix = lock === 'update' ? tx.lockForUpdate() : lock === 'share' ? tx.lockForShare() : ''
  const rows = await tx.query(`SELECT ${releaseColumns(tx.engine)} FROM releases WHERE id = $1${suffix}`, [releaseId])
  return rows[0] ? toReleaseRecord(rows[0]) : null
}

async function loadWorkspaceReleases(tx: ReleaseTx, workspaceId: string, lock: '' | 'update' = ''): Promise<ReleaseRecord[]> {
  const suffix = lock === 'update' ? tx.lockForUpdate() : ''
  const rows = await tx.query(
    `SELECT ${releaseColumns(tx.engine)} FROM releases WHERE workspace_id = $1 ORDER BY rank ASC${suffix}`,
    [workspaceId]
  )
  return rows.map(toReleaseRecord)
}

export async function listReleaseRowsAsync(adapter: StorageAdapter, workspaceId: string): Promise<ReleaseRecord[]> {
  if (adapter.engine === 'postgres') {
    const result = await adapter.requirePostgres().query(
      `SELECT ${RELEASE_COLUMNS_PG} FROM releases WHERE workspace_id = $1 ORDER BY rank ASC`,
      [workspaceId]
    )
    return result.rows.map(toReleaseRecord)
  }
  const rows = adapter.requireSqlite()
    .prepare(`SELECT ${RELEASE_COLUMNS_SQLITE} FROM releases WHERE workspace_id = ? ORDER BY rank ASC`)
    .all(workspaceId) as Row[]
  return rows.map(toReleaseRecord)
}

async function insertReleaseEvent(
  tx: ReleaseTx,
  workspaceId: string,
  releaseId: string | null,
  eventType: string,
  actorAgentId: string | undefined,
  payload: Record<string, unknown>,
  now: string
): Promise<void> {
  await tx.query(
    `INSERT INTO release_events (workspace_id, release_id, event_type, actor_agent_id, payload_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [workspaceId, releaseId, eventType, actorAgentId ?? null, JSON.stringify(payload), now]
  )
}

async function assertNameFree(tx: ReleaseTx, workspaceId: string, name: string, exceptId?: string): Promise<void> {
  const rows = await tx.query(
    `SELECT id FROM releases WHERE workspace_id = $1 AND lower(name) = lower($2)`,
    [workspaceId, name]
  )
  const clash = rows.find((row) => row.id !== exceptId)
  if (clash) throw new ReleaseError('RELEASE_NAME_TAKEN', `Release name "${name}" already exists in workspace ${workspaceId}.`, { releaseId: clash.id })
}

async function assertPredecessor(tx: ReleaseTx, workspaceId: string, releaseId: string | null, predecessorId: string): Promise<void> {
  if (predecessorId === releaseId) {
    throw new ReleaseError('RELEASE_PREDECESSOR_CYCLE', 'A release cannot be its own predecessor.', { path: [predecessorId] })
  }
  const predecessor = await loadRelease(tx, predecessorId)
  if (!predecessor) throw new ReleaseError('RELEASE_NOT_FOUND', `Predecessor release not found: ${predecessorId}`)
  if (predecessor.workspaceId !== workspaceId) {
    throw new ReleaseError('RELEASE_CROSS_WORKSPACE', 'Predecessor must belong to the same workspace.', { predecessorReleaseId: predecessorId })
  }
  // Walk the predecessor chain from the candidate; reaching this release closes a cycle.
  const path = [predecessorId]
  let cursor: string | undefined = predecessor.predecessorReleaseId
  for (let depth = 0; cursor && depth < 64; depth++) {
    if (cursor === releaseId) {
      throw new ReleaseError('RELEASE_PREDECESSOR_CYCLE', 'Predecessor chain would form a cycle.', { path: [...path, cursor] })
    }
    if (path.includes(cursor)) break
    path.push(cursor)
    const next = await loadRelease(tx, cursor)
    cursor = next?.predecessorReleaseId
  }
}

// ---------------------------------------------------------------------------------------------
// Mutations (contract 5.1)
// ---------------------------------------------------------------------------------------------

export async function createReleaseAsync(deps: ReleasesDeps, input: unknown): Promise<ReleaseRecord> {
  const parsed = ReleaseCreateInputSchema.parse(input)
  if (!(await deps.workspaceExistsAsync(parsed.workspaceId))) {
    throw new ReleaseError('WORKSPACE_NOT_FOUND', `Workspace not found: ${parsed.workspaceId}`)
  }
  const now = new Date().toISOString()
  const id = randomUUID()
  const record = await withTx(deps.getAdapter(), async (tx) => {
    await assertNameFree(tx, parsed.workspaceId, parsed.name)
    if (parsed.predecessorReleaseId) await assertPredecessor(tx, parsed.workspaceId, null, parsed.predecessorReleaseId)
    const existing = await loadWorkspaceReleases(tx, parsed.workspaceId, 'update')
    const maxRank = existing.reduce((max, release) => Math.max(max, release.rank), 0)
    let rank = parsed.rank ?? maxRank + 1
    if (rank > maxRank + 1) rank = maxRank + 1
    if (parsed.rank !== undefined && rank <= maxRank) {
      // Shift later releases down by one through a negative-rank staging step so the unique index holds.
      await tx.query(`UPDATE releases SET rank = -rank WHERE workspace_id = $1 AND rank >= $2`, [parsed.workspaceId, rank])
      await tx.query(`UPDATE releases SET rank = -rank + 1 WHERE workspace_id = $1 AND rank < 0`, [parsed.workspaceId])
    }
    const executionMode = parsed.executionMode ?? impliedExecutionModeForState('planned')
    await tx.query(
      `INSERT INTO releases (id, workspace_id, name, version, start_date, target_date, rank, state, execution_mode, predecessor_release_id, revision, metadata_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'planned', $8, $9, 1, NULL, $10, $11)`,
      [id, parsed.workspaceId, parsed.name, parsed.version ?? null, parsed.startDate ?? null, parsed.targetDate ?? null, rank, executionMode, parsed.predecessorReleaseId ?? null, now, now]
    )
    await insertReleaseEvent(tx, parsed.workspaceId, id, 'release_created', parsed.actorAgentId, { name: parsed.name, rank, executionMode, actorAgent: parsed.actorAgent }, now)
    const created = await loadRelease(tx, id)
    if (!created) throw new Error(`Unable to load release: ${id}`)
    return created
  })
  deps.invalidateCaches?.(parsed.workspaceId)
  return record
}

// How permissive a mode is, for deciding whether a policy edit widened or narrowed dispatch.
const EXECUTION_MODE_RANK: Record<ReleaseExecutionMode, number> = {
  planning_only: 0,
  selective: 1,
  open: 2
}

function executionModeRank(mode: ReleaseExecutionMode): number {
  return EXECUTION_MODE_RANK[mode]
}

export function releasePolicyWidened(from: ReleaseExecutionMode, to: ReleaseExecutionMode): boolean {
  return executionModeRank(to) > executionModeRank(from)
}

function assertTransition(from: ReleaseState, to: ReleaseState): void {
  if (from === to) return
  if (!RELEASE_TRANSITIONS[from].includes(to)) {
    throw new ReleaseError('RELEASE_INVALID_TRANSITION', `Invalid release transition: ${from} -> ${to}.`, { from, to })
  }
}

/**
 * Contract 6.4: leaving `active` clears scheduler-written assignments on the release's still-unclaimed
 * `ready` tasks. Lead or operator assignments (any other claimMode) are left in place and stay held.
 */
async function clearSchedulerAssignmentsOnDeactivation(
  tx: ReleaseTx,
  deps: ReleasesDeps,
  release: ReleaseRecord,
  actorAgentId: string | undefined,
  actorAgent: string | undefined,
  now: string
): Promise<string[]> {
  const listId = workspaceTaskListId(deps.namespace, release.workspaceId)
  const rows = await tx.query<{ id: string; metadataJson: string | null }>(
    `SELECT id, metadata_json as "metadataJson" FROM tasks WHERE release_id = $1 AND status = 'ready'${tx.lockForUpdate()}`,
    [release.id]
  )
  const cleared: string[] = []
  for (const row of rows) {
    const metadata = parseJsonObject(row.metadataJson)
    if (!metadata) continue
    const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
      ? { ...(metadata.routing as Record<string, unknown>) }
      : undefined
    if (!routing || readStringValue(routing.claimMode) !== 'scheduler_idle_wake') continue
    const previousAssignee = readStringValue(metadata.assignedAgentId) || readStringValue(routing.assignedAgentId)
    delete routing.assignedAgentId
    delete routing.assignedDisplayName
    delete routing.claimMode
    const next: Record<string, unknown> = { ...metadata, routing }
    delete next.assignedAgentId
    delete next.assignedDisplayName
    delete next.assignedClaim
    await tx.query(`UPDATE tasks SET metadata_json = $1, updated_at = $2 WHERE id = $3`, [JSON.stringify(next), now, row.id])
    await deps.insertTaskEventAsync(
      listId, row.id, 'release_gate_unassigned', actorAgent,
      { releaseId: release.id, releaseState: release.state, previousAssignee, at: now }, actorAgentId, tx.pgClient
    )
    cleared.push(row.id)
  }
  return cleared
}

export async function updateReleaseAsync(deps: ReleasesDeps, input: unknown): Promise<ReleaseRecord> {
  const parsed = ReleaseUpdateInputSchema.parse(input)
  const now = new Date().toISOString()
  const record = await withTx(deps.getAdapter(), async (tx) => {
    const current = await loadRelease(tx, parsed.releaseId, 'update')
    if (!current) throw new ReleaseError('RELEASE_NOT_FOUND', `Release not found: ${parsed.releaseId}`)
    if (current.revision !== parsed.expectedRevision) {
      throw new ReleaseError('RELEASE_REVISION_CONFLICT', `Release ${current.id} changed (revision ${current.revision}, expected ${parsed.expectedRevision}). Reload and resubmit.`, {
        releaseId: current.id, currentRevision: current.revision, expectedRevision: parsed.expectedRevision
      })
    }
    const nextName = parsed.name ?? current.name
    if (nextName.toLowerCase() !== current.name.toLowerCase()) await assertNameFree(tx, current.workspaceId, nextName, current.id)
    const nextPredecessor = parsed.predecessorReleaseId === undefined ? (current.predecessorReleaseId ?? null) : parsed.predecessorReleaseId
    if (nextPredecessor && nextPredecessor !== current.predecessorReleaseId) {
      await assertPredecessor(tx, current.workspaceId, current.id, nextPredecessor)
    }
    const nextState = parsed.state ?? current.state
    assertTransition(current.state, nextState)
    const activated = nextState === 'active' && current.state !== 'active'
    const deactivated = current.state === 'active' && nextState !== 'active'
    if (activated) {
      const others = (await loadWorkspaceReleases(tx, current.workspaceId)).filter((r) => r.state === 'active' && r.id !== current.id)
      if (others.length > 0 && !parsed.allowParallel) {
        throw new ReleaseError('RELEASE_ALREADY_ACTIVE', `Workspace ${current.workspaceId} already has an active release. Pass allowParallel: true to activate another one deliberately.`, {
          activeReleaseIds: others.map((r) => r.id)
        })
      }
    }
    const nextVersion = parsed.version === undefined ? (current.version ?? null) : parsed.version
    const nextStart = parsed.startDate === undefined ? (current.startDate ?? null) : parsed.startDate
    const nextTarget = parsed.targetDate === undefined ? (current.targetDate ?? null) : parsed.targetDate
    const releasedAt = nextState === 'released' ? now : (current.releasedAt ?? null)
    // Execution policy is stored, never derived at read time. A caller that names it wins; a bare
    // state transition applies that state's implied mode once, as an explicit audited write, so an
    // operator who never touches the policy keeps the familiar activate-to-execute behavior while
    // anyone who does set a mode keeps it independent of lifecycle state.
    const nextExecutionMode = parsed.executionMode
      ?? (nextState !== current.state ? impliedExecutionModeForState(nextState) : current.executionMode)
    await tx.query(
      `UPDATE releases SET name = $1, version = $2, start_date = $3, target_date = $4, predecessor_release_id = $5,
         state = $6, execution_mode = $7, released_at = $8, revision = revision + 1, updated_at = $9
       WHERE id = $10`,
      [nextName, nextVersion, nextStart, nextTarget, nextPredecessor, nextState, nextExecutionMode, releasedAt, now, current.id]
    )
    const executionModeChanged = nextExecutionMode !== current.executionMode
    const payload: Record<string, unknown> = { from: current.state, to: nextState, actorAgent: parsed.actorAgent }
    if (executionModeChanged) {
      payload.executionMode = { from: current.executionMode, to: nextExecutionMode }
    }
    // A narrowing policy strands scheduler-pinned unclaimed work exactly as deactivation does, so
    // both trigger the same 6.4 cleanup; a lead or operator assignment is still left in place.
    const narrowed = executionModeChanged && executionModeRank(nextExecutionMode) < executionModeRank(current.executionMode)
    if (deactivated || narrowed) {
      payload.clearedSchedulerAssignments = await clearSchedulerAssignmentsOnDeactivation(tx, deps, { ...current, state: nextState }, parsed.actorAgentId, parsed.actorAgent, now)
    }
    const eventType = nextState !== current.state
      ? 'release_state_changed'
      : executionModeChanged ? 'release_execution_mode_changed' : 'release_updated'
    await insertReleaseEvent(tx, current.workspaceId, current.id, eventType, parsed.actorAgentId, payload, now)
    const updated = await loadRelease(tx, current.id)
    if (!updated) throw new Error(`Unable to load release: ${current.id}`)
    return updated
  })
  deps.invalidateCaches?.(record.workspaceId)
  return record
}

export async function reorderReleasesAsync(deps: ReleasesDeps, input: unknown): Promise<ReleaseRecord[]> {
  const parsed = ReleaseReorderInputSchema.parse(input)
  const now = new Date().toISOString()
  const out = await withTx(deps.getAdapter(), async (tx) => {
    const releases = await loadWorkspaceReleases(tx, parsed.workspaceId, 'update')
    const ids = new Set(releases.map((r) => r.id))
    const ordered = parsed.orderedReleaseIds
    if (ordered.length !== ids.size || new Set(ordered).size !== ordered.length || ordered.some((id: string) => !ids.has(id))) {
      throw new ReleaseError('RELEASE_REORDER_INCOMPLETE', 'orderedReleaseIds must list every release of the workspace exactly once.', {
        expected: [...ids], received: ordered
      })
    }
    const stale = releases.filter((r) => parsed.expectedRevisions[r.id] !== r.revision)
    if (stale.length > 0) {
      throw new ReleaseError('RELEASE_REVISION_CONFLICT', 'One or more releases changed since they were read.', {
        stale: stale.map((r) => ({ releaseId: r.id, currentRevision: r.revision, expectedRevision: parsed.expectedRevisions[r.id] ?? null }))
      })
    }
    for (const [index, id] of ordered.entries()) {
      await tx.query(`UPDATE releases SET rank = $1, revision = revision + 1, updated_at = $2 WHERE id = $3`, [-(index + 1), now, id])
    }
    await tx.query(`UPDATE releases SET rank = -rank WHERE workspace_id = $1 AND rank < 0`, [parsed.workspaceId])
    await insertReleaseEvent(tx, parsed.workspaceId, null, 'release_reordered', parsed.actorAgentId, { order: ordered, actorAgent: parsed.actorAgent }, now)
    return loadWorkspaceReleases(tx, parsed.workspaceId)
  })
  deps.invalidateCaches?.(parsed.workspaceId)
  return out
}

// ---------------------------------------------------------------------------------------------
// Reads (contract 5.2 / 8)
// ---------------------------------------------------------------------------------------------

export async function listReleasesAsync(
  deps: ReleasesDeps,
  input: unknown
): Promise<{ workspaceId: string; releases: ReleaseWithProgress[]; backlog: ReleaseProgress }> {
  const parsed = ReleaseListInputSchema.parse(input)
  const graph = await deps.getTaskGraphAsync(workspaceTaskListId(deps.namespace, parsed.workspaceId))
  const releases = (graph.releases ?? await listReleaseRowsAsync(deps.getAdapter(), parsed.workspaceId))
    .filter((release) => parsed.includeCancelled || release.state !== 'cancelled')
    .map((release) => ({ ...release, progress: computeReleaseProgress(graph, release.id) }))
  return { workspaceId: parsed.workspaceId, releases, backlog: computeReleaseProgress(graph, null) }
}

export async function getReleaseAsync(
  deps: ReleasesDeps,
  input: unknown
): Promise<(ReleaseWithProgress & { roots: Array<{ taskId: string; title: string; status: string; memberCount: number }> }) | null> {
  const parsed = ReleaseGetInputSchema.parse(input)
  const adapter = deps.getAdapter()
  const row = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query(`SELECT ${RELEASE_COLUMNS_PG} FROM releases WHERE id = $1`, [parsed.releaseId])).rows[0]
    : adapter.requireSqlite().prepare(`SELECT ${RELEASE_COLUMNS_SQLITE} FROM releases WHERE id = ?`).get(parsed.releaseId)
  if (!row) return null
  const release = toReleaseRecord(row as Row)
  const graph = await deps.getTaskGraphAsync(workspaceTaskListId(deps.namespace, release.workspaceId))
  const taskById = graphTaskIndex(graph)
  const roots = new Map<string, { taskId: string; title: string; status: string; memberCount: number }>()
  for (const task of graph.tasks) {
    if ((task.releaseId ?? null) !== release.id) continue
    const resolution = resolveMembershipRoot(task.id, taskById)
    const root = taskById.get(resolution.rootId) ?? task
    const entry = roots.get(root.id) ?? { taskId: root.id, title: root.title, status: root.status, memberCount: 0 }
    entry.memberCount += 1
    roots.set(root.id, entry)
  }
  return { ...release, progress: computeReleaseProgress(graph, release.id), roots: [...roots.values()] }
}

// ---------------------------------------------------------------------------------------------
// Atomic membership move (contract 5.4)
// ---------------------------------------------------------------------------------------------

export async function moveTasksToReleaseAsync(deps: ReleasesDeps, input: unknown): Promise<TaskReleaseMoveReceipt> {
  const parsed = TaskReleaseMoveInputSchema.parse(input)
  const listId = workspaceTaskListId(deps.namespace, parsed.workspaceId)
  const graph = await deps.getTaskGraphAsync(listId)
  const taskById = graphTaskIndex(graph)
  const now = new Date().toISOString()
  const batchId = randomUUID()

  const receipt = await withTx(deps.getAdapter(), async (tx) => {
    // 1. target release
    let target: ReleaseRecord | null = null
    if (parsed.targetReleaseId) {
      target = await loadRelease(tx, parsed.targetReleaseId, 'share')
      if (!target) throw new ReleaseError('RELEASE_NOT_FOUND', `Release not found: ${parsed.targetReleaseId}`)
      if (target.workspaceId !== parsed.workspaceId) {
        throw new ReleaseError('RELEASE_CROSS_WORKSPACE', 'Target release belongs to another workspace.', { targetReleaseId: target.id, workspaceId: target.workspaceId })
      }
      if (target.state === 'released') {
        throw new ReleaseError('RELEASE_SCOPE_LOCKED', `Release "${target.name}" is released; its scope is frozen.`, { releaseId: target.id })
      }
    }

    // 2. roots: existence, workspace, root-ness, resolvability, expectedUpdatedAt
    const rootIds = parsed.items.map((item: { taskId: string }) => item.taskId)
    const lockedRoots = await tx.query<{ id: string; listId: string; updatedAt: string; releaseId: string | null }>(
      tx.engine === 'postgres'
        ? `SELECT id, list_id as "listId", to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt", release_id as "releaseId"
           FROM tasks WHERE id = ANY($1) ORDER BY id${tx.lockForUpdate()}`
        : `SELECT id, list_id as listId, updated_at as updatedAt, release_id as releaseId
           FROM tasks WHERE id IN (${rootIds.map(() => '?').join(', ')}) ORDER BY id`,
      tx.engine === 'postgres' ? [rootIds] : rootIds
    )
    const lockedById = new Map(lockedRoots.map((row) => [row.id, row]))
    const stale: Array<{ taskId: string; expectedUpdatedAt: string; currentUpdatedAt: string }> = []
    for (const item of parsed.items) {
      const row = lockedById.get(item.taskId)
      if (!row) throw new ReleaseError('TASK_NOT_FOUND', `Task not found: ${item.taskId}`, { taskId: item.taskId })
      if (row.listId !== listId) {
        throw new ReleaseError('RELEASE_CROSS_WORKSPACE', `Task ${item.taskId} does not belong to workspace ${parsed.workspaceId}.`, { taskId: item.taskId })
      }
      if (!taskById.has(item.taskId)) throw new ReleaseError('TASK_NOT_FOUND', `Task not in workspace graph: ${item.taskId}`, { taskId: item.taskId })
      const resolution = resolveMembershipRoot(item.taskId, taskById)
      if (resolution.unresolvable) {
        throw new ReleaseError('ROOT_UNRESOLVABLE', `Membership root of ${item.taskId} cannot be resolved (${resolution.unresolvable}).`, { taskId: item.taskId, reason: resolution.unresolvable, path: resolution.path })
      }
      if (resolution.rootId !== item.taskId) {
        throw new ReleaseError('CHILD_RELEASE_DIVERGENCE', `Task ${item.taskId} inherits its release from ${resolution.rootId}; move that root instead.`, { taskId: item.taskId, rootTaskId: resolution.rootId })
      }
      if (row.updatedAt !== item.expectedUpdatedAt) {
        stale.push({ taskId: item.taskId, expectedUpdatedAt: item.expectedUpdatedAt, currentUpdatedAt: row.updatedAt })
      }
    }
    if (stale.length > 0) {
      throw new ReleaseError('RELEASE_MEMBERSHIP_CONFLICT', 'One or more tasks changed after they were read. No move was applied; reload and resubmit.', { stale })
    }

    // 3. current scope of every root must not be released
    const currentReleaseIds = new Set(lockedRoots.map((row) => row.releaseId).filter((id): id is string => Boolean(id)))
    for (const releaseId of currentReleaseIds) {
      const release = await loadRelease(tx, releaseId, 'share')
      if (release?.state === 'released') {
        throw new ReleaseError('RELEASE_SCOPE_LOCKED', `Release "${release.name}" is released; its members cannot be moved out.`, { releaseId })
      }
    }

    // 4. subtrees, locked in id order
    const rootOf = new Map<string, string>()
    const fromRelease = new Map<string, string | null>()
    for (const rootId of rootIds) {
      const { members, unresolvable } = computeSubtree(rootId, taskById)
      if (unresolvable.length > 0) {
        throw new ReleaseError('ROOT_UNRESOLVABLE', `Subtree of ${rootId} contains tasks whose root cannot be resolved.`, { rootTaskId: rootId, tasks: unresolvable.map((r) => ({ taskId: r.path[0], reason: r.unresolvable, path: r.path })) })
      }
      for (const memberId of members) {
        rootOf.set(memberId, rootId)
        fromRelease.set(memberId, taskById.get(memberId)?.releaseId ?? null)
      }
    }
    const memberIds = [...rootOf.keys()].sort()
    const lockedMembers = await tx.query<{ id: string; status: string }>(
      tx.engine === 'postgres'
        ? `SELECT id, status FROM tasks WHERE id = ANY($1) ORDER BY id${tx.lockForUpdate()}`
        : `SELECT id, status FROM tasks WHERE id IN (${memberIds.map(() => '?').join(', ')}) ORDER BY id`,
      tx.engine === 'postgres' ? [memberIds] : memberIds
    )

    // 5. active work acknowledgement
    const activeWork = lockedMembers.filter((row) => (AGENT_ACTIVE_WORK_STATUSES as readonly string[]).includes(row.status)).map((row) => row.id)
    if (activeWork.length > 0 && !parsed.acknowledgeActiveWork) {
      throw new ReleaseError('RELEASE_MOVE_ACTIVE_WORK', 'The selection contains tasks with running agent work. Pass acknowledgeActiveWork: true to move them without interrupting the claims.', { tasks: activeWork })
    }

    // 6. write membership; nothing else on the row changes except a declared releaseIntent, which
    // this explicit move supersedes so a later ready transition does not refuse a stale declaration
    await tx.query(
      tx.engine === 'postgres'
        ? `UPDATE tasks SET release_id = $1, updated_at = $2 WHERE id = ANY($3)`
        : `UPDATE tasks SET release_id = ?, updated_at = ? WHERE id IN (${memberIds.map(() => '?').join(', ')})`,
      tx.engine === 'postgres' ? [parsed.targetReleaseId, now, memberIds] : [parsed.targetReleaseId, now, ...memberIds]
    )
    const declared = await tx.query<{ id: string; metadataJson: string | null }>(
      tx.engine === 'postgres'
        ? `SELECT id, metadata_json AS "metadataJson" FROM tasks WHERE id = ANY($1) ORDER BY id`
        : `SELECT id, metadata_json AS metadataJson FROM tasks WHERE id IN (${memberIds.map(() => '?').join(', ')}) ORDER BY id`,
      tx.engine === 'postgres' ? [memberIds] : memberIds
    )
    const intentReconciled: string[] = []
    for (const row of declared) {
      const metadata = row.metadataJson ? JSON.parse(row.metadataJson) as Record<string, unknown> : null
      const intent = metadata?.releaseIntent as { releaseId?: unknown } | undefined
      if (!metadata || !intent || typeof intent !== 'object' || intent.releaseId === parsed.targetReleaseId) continue
      metadata.releaseIntent = { releaseId: parsed.targetReleaseId, reason: `Superseded by explicit release move ${batchId}.` }
      await tx.query(
        tx.engine === 'postgres' ? 'UPDATE tasks SET metadata_json = $1 WHERE id = $2' : 'UPDATE tasks SET metadata_json = ? WHERE id = ?',
        [JSON.stringify(metadata), row.id]
      )
      intentReconciled.push(row.id)
    }

    // 7. audit
    const moved: TaskReleaseMoveReceipt['moved'] = []
    for (const memberId of memberIds) {
      const from = fromRelease.get(memberId) ?? null
      await deps.insertTaskEventAsync(
        listId, memberId, 'task_release_moved', parsed.actorAgent,
        { from, to: parsed.targetReleaseId, rootTaskId: rootOf.get(memberId), actorAgentId: parsed.actorAgentId, batchId,
          ...(intentReconciled.includes(memberId) ? { releaseIntentReconciled: true } : {}) }, parsed.actorAgentId, tx.pgClient
      )
      moved.push({ taskId: memberId, rootTaskId: rootOf.get(memberId)!, fromReleaseId: from, updatedAt: now })
    }
    await insertReleaseEvent(tx, parsed.workspaceId, parsed.targetReleaseId, 'release_membership_moved', parsed.actorAgentId, {
      batchId, roots: rootIds, memberCount: memberIds.length, activeWorkAcknowledged: activeWork, actorAgent: parsed.actorAgent
    }, now)

    return { ok: true as const, workspaceId: parsed.workspaceId, targetReleaseId: parsed.targetReleaseId, batchId, moved, activeWorkAcknowledged: activeWork }
  })
  deps.invalidateCaches?.(parsed.workspaceId)
  return receipt
}

// ---------------------------------------------------------------------------------------------
// Creation and re-parent inheritance (contract 4.2), used by tasks-crud.
// ---------------------------------------------------------------------------------------------

/**
 * Release a new or re-parented task must carry, derived from its membership root through the
 * graph of its list. Returns `undefined` when the task has no parent in the graph (it is its own
 * root and keeps whatever it explicitly asked for, normally NULL).
 */
export function inheritedReleaseForMetadata(
  metadata: Record<string, unknown> | undefined,
  taskId: string,
  graph: TaskGraph
): { releaseId: string | null; rootTaskId: string; releaseState: ReleaseState | null } | { unresolvable: 'depth_cap' | 'cycle'; path: string[] } | undefined {
  const taskById = graphTaskIndex(graph)
  const probe = { id: taskId, metadata } as TaskGraphNode
  const parentId = parentOf(probe, taskById)
  if (!parentId) return undefined
  const resolution = resolveMembershipRoot(parentId, taskById)
  if (resolution.unresolvable) return { unresolvable: resolution.unresolvable, path: [taskId, ...resolution.path] }
  const root = taskById.get(resolution.rootId)!
  const releaseId = root.releaseId ?? null
  const state = releaseId ? (graph.releasesById?.[releaseId]?.state ?? null) : null
  return { releaseId, rootTaskId: root.id, releaseState: state }
}

export function hierarchyKeysChanged(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): boolean {
  const pick = (m: Record<string, unknown> | undefined) => [
    readStringValue(m?.parentSummaryTaskId) ?? '',
    readStringValue(m?.summaryTaskId) ?? '',
    readStringValue(m?.parentTaskId) ?? ''
  ].join('|')
  return pick(before) !== pick(after)
}


// ---------------------------------------------------------------------------------------------
// Lookup-based inheritance for tasks-crud (create and re-parent), independent of a graph load.
// ---------------------------------------------------------------------------------------------

type ParentLike = Pick<TaskRecord, 'id' | 'metadata' | 'releaseId'> | null

function parentIdFromMetadata(taskId: string, metadata: Record<string, unknown> | undefined): string | undefined {
  const candidate =
    readStringValue(metadata?.parentSummaryTaskId) ||
    readStringValue(metadata?.summaryTaskId) ||
    readStringValue(metadata?.parentTaskId)
  return candidate && candidate !== taskId ? candidate : undefined
}

export type InheritedRelease =
  | { releaseId: string | null; rootTaskId: string }
  | { unresolvable: 'depth_cap' | 'cycle'; path: string[] }
  | undefined

function walkInherited(
  taskId: string,
  metadata: Record<string, unknown> | undefined,
  chain: ParentLike[]
): InheritedRelease {
  // chain[i] is the i-th ancestor already fetched by the caller (null when missing).
  if (chain.length === 0 || !chain[0]) return undefined
  const path = [taskId]
  let last: NonNullable<ParentLike> = chain[0]
  for (const node of chain) {
    if (!node) break
    if (path.includes(node.id)) return { unresolvable: 'cycle', path: [...path, node.id] }
    path.push(node.id)
    last = node
  }
  if (chain.length > ROOT_WALK_MAX_DEPTH) return { unresolvable: 'depth_cap', path }
  return { releaseId: last.releaseId ?? null, rootTaskId: last.id }
}

export function resolveInheritedReleaseSync(
  taskId: string,
  metadata: Record<string, unknown> | undefined,
  getTask: (id: string) => ParentLike
): InheritedRelease {
  const chain: ParentLike[] = []
  let nextId = parentIdFromMetadata(taskId, metadata)
  const seen = new Set<string>([taskId])
  while (nextId) {
    if (seen.has(nextId)) { chain.push({ id: nextId, metadata: undefined, releaseId: null }); break }
    seen.add(nextId)
    const node = getTask(nextId)
    if (!node) break
    chain.push(node)
    if (chain.length > ROOT_WALK_MAX_DEPTH) break
    nextId = parentIdFromMetadata(node.id, node.metadata)
  }
  return walkInherited(taskId, metadata, chain)
}

export async function resolveInheritedReleaseAsync(
  taskId: string,
  metadata: Record<string, unknown> | undefined,
  getTask: (id: string) => Promise<ParentLike>
): Promise<InheritedRelease> {
  const chain: ParentLike[] = []
  let nextId = parentIdFromMetadata(taskId, metadata)
  const seen = new Set<string>([taskId])
  while (nextId) {
    if (seen.has(nextId)) { chain.push({ id: nextId, metadata: undefined, releaseId: null }); break }
    seen.add(nextId)
    const node = await getTask(nextId)
    if (!node) break
    chain.push(node)
    if (chain.length > ROOT_WALK_MAX_DEPTH) break
    nextId = parentIdFromMetadata(node.id, node.metadata)
  }
  return walkInherited(taskId, metadata, chain)
}

export function readReleaseStateSync(sqlite: any, releaseId: string): ReleaseState | null {
  const row = sqlite.prepare('SELECT state FROM releases WHERE id = ?').get(releaseId) as { state?: string } | undefined
  return (row?.state as ReleaseState | undefined) ?? null
}

export async function readReleaseStateAsync(queryable: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }, releaseId: string): Promise<ReleaseState | null> {
  const result = await queryable.query('SELECT state FROM releases WHERE id = $1', [releaseId])
  return (result.rows[0]?.state as ReleaseState | undefined) ?? null
}

export interface ReleaseClaimPolicyRow {
  state: ReleaseState | null
  executionMode: ReleaseExecutionMode | null
}

export function readReleaseClaimPolicySync(sqlite: any, releaseId: string): ReleaseClaimPolicyRow {
  const row = sqlite.prepare('SELECT state, execution_mode as executionMode FROM releases WHERE id = ?').get(releaseId) as
    { state?: string; executionMode?: string } | undefined
  return {
    state: (row?.state as ReleaseState | undefined) ?? null,
    executionMode: normalizeReleaseExecutionMode(row?.executionMode)
  }
}

export async function readReleaseClaimPolicyAsync(
  queryable: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> },
  releaseId: string
): Promise<ReleaseClaimPolicyRow> {
  const result = await queryable.query('SELECT state, execution_mode as "executionMode" FROM releases WHERE id = $1', [releaseId])
  const row = result.rows[0] as { state?: string; executionMode?: string } | undefined
  return {
    state: (row?.state as ReleaseState | undefined) ?? null,
    executionMode: normalizeReleaseExecutionMode(row?.executionMode)
  }
}

/** Throws the contract errors for a task that would join an unresolvable or released scope. */
export function assertInheritedReleaseWritable(taskId: string, inherited: InheritedRelease, state: ReleaseState | null): void {
  if (!inherited) return
  if ('unresolvable' in inherited) {
    throw new ReleaseError('ROOT_UNRESOLVABLE', `Membership root of ${taskId} cannot be resolved (${inherited.unresolvable}).`, { taskId, reason: inherited.unresolvable, path: inherited.path })
  }
  if (inherited.releaseId && state === 'released') {
    throw new ReleaseError('RELEASE_SCOPE_LOCKED', `Task ${taskId} would join released release ${inherited.releaseId}; its scope is frozen.`, { taskId, releaseId: inherited.releaseId, rootTaskId: inherited.rootTaskId })
  }
}

/** Ids of every task in the list whose membership root is `rootId` (root included), from minimal rows. */
export function subtreeIdsFromRows(rootId: string, rows: Array<{ id: string; metadataJson: string | null; releaseId?: string | null }>): string[] {
  const taskById = new Map<string, TaskGraphNode>()
  for (const row of rows) {
    taskById.set(row.id, { id: row.id, metadata: parseJsonObject(row.metadataJson), releaseId: row.releaseId ?? null } as TaskGraphNode)
  }
  return computeSubtree(rootId, taskById).members
}

export function loadListMembershipRowsSync(sqlite: any, listId: string): Array<{ id: string; metadataJson: string | null; releaseId: string | null }> {
  return sqlite.prepare('SELECT id, metadata_json as metadataJson, release_id as releaseId FROM tasks WHERE list_id = ?').all(listId)
}

export async function loadListMembershipRowsAsync(
  queryable: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> },
  listId: string
): Promise<Array<{ id: string; metadataJson: string | null; releaseId: string | null }>> {
  const result = await queryable.query('SELECT id, metadata_json as "metadataJson", release_id as "releaseId" FROM tasks WHERE list_id = $1', [listId])
  return result.rows
}
