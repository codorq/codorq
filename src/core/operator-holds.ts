import { randomUUID } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'
import { parseJsonObject } from './metadata-utils.js'

// An operator hold stops new work in its scope without rewriting any other control. It is its own
// record, never folded into workspace.status or family policy, so ending one hold cannot clear a
// workspace pause, a family pause, an agent pause, a release hold or a planned-restart drain that
// some other actor set. `draining` lets work that was already authorized reach a safe handoff;
// the hold becomes `paused` once nothing in its scope is still in flight.

export type OperatorHoldScope = 'runtime' | 'workspace' | 'group'
export type OperatorHoldState = 'draining' | 'paused'
export type OperatorHoldEndReason = 'resumed' | 'expired'

export const OPERATOR_HOLD_SCOPES: readonly OperatorHoldScope[] = ['runtime', 'workspace', 'group']
export const IN_FLIGHT_TASK_STATUSES = ['in_progress', 'review_in_progress', 'qa_in_progress'] as const

export interface OperatorHoldRecord {
  id: string
  scope: OperatorHoldScope
  /** Workspace id for workspace scope, group id for group scope; null for runtime scope. */
  scopeId: string | null
  /** Agent families the hold applies to; null means every family. */
  families: string[] | null
  state: OperatorHoldState
  reason?: string
  actor: string
  createdAt: string
  updatedAt: string
  expiresAt?: string
  endedAt?: string
  endReason?: OperatorHoldEndReason
}

export interface WorkspaceHoldView {
  status: string
  operatorHolds?: OperatorHoldRecord[]
}

export interface EffectiveWorkspaceHold {
  state: OperatorHoldState
  /** The legacy workspace.status pause or drain, when one is set. */
  workspaceStatus?: 'paused' | 'draining'
  holds: OperatorHoldRecord[]
  /**
   * True when only draining operator holds apply. Work that an agent already owns may then continue
   * to a safe handoff; nothing new may start. A legacy status pause or drain keeps its stricter rule.
   */
  allowsOwnedContinuation: boolean
}

export function isOperatorHoldActive(hold: OperatorHoldRecord, nowMs = Date.now()): boolean {
  if (hold.endedAt) return false
  if (hold.expiresAt && Date.parse(hold.expiresAt) <= nowMs) return false
  return true
}

/** Without a family, only holds that cover every family apply: a family hold is enforced per agent. */
export function operatorHoldAppliesToFamily(hold: OperatorHoldRecord, family?: string): boolean {
  if (!hold.families) return true
  if (!family) return false
  return hold.families.includes(family.trim().toLowerCase())
}

export function resolveWorkspaceHold(
  workspace: WorkspaceHoldView | null | undefined,
  family?: string,
  nowMs = Date.now()
): EffectiveWorkspaceHold | null {
  if (!workspace) return null
  const workspaceStatus = workspace.status === 'paused' || workspace.status === 'draining' ? workspace.status : undefined
  const holds = (workspace.operatorHolds || []).filter(hold =>
    isOperatorHoldActive(hold, nowMs) && operatorHoldAppliesToFamily(hold, family))
  if (!workspaceStatus && holds.length === 0) return null
  const paused = workspaceStatus === 'paused' || holds.some(hold => hold.state === 'paused')
  return {
    state: paused ? 'paused' : 'draining',
    workspaceStatus,
    holds,
    allowsOwnedContinuation: !workspaceStatus && !paused
  }
}

export function describeWorkspaceHold(hold: EffectiveWorkspaceHold): string {
  const parts: string[] = []
  if (hold.workspaceStatus) parts.push(`workspace ${hold.workspaceStatus}`)
  for (const entry of hold.holds) {
    const families = entry.families ? ` for ${entry.families.join(', ')}` : ''
    parts.push(`${entry.scope} hold ${entry.id.slice(0, 8)} ${entry.state}${families}`)
  }
  return parts.join('; ')
}

export interface OperatorHoldsDeps {
  adapter: StorageAdapter
}

interface OperatorHoldRow {
  id: string
  scope: string
  scopeId: string | null
  familiesJson: string | null
  state: string
  reason: string | null
  actor: string
  createdAt: string
  updatedAt: string
  expiresAt: string | null
  endedAt: string | null
  endReason: string | null
}

const SELECT_COLUMNS_SQLITE = `id, scope, scope_id as scopeId, families_json as familiesJson, state, reason, actor,
  created_at as createdAt, updated_at as updatedAt, expires_at as expiresAt, ended_at as endedAt, end_reason as endReason`
const SELECT_COLUMNS_PG = `id, scope, scope_id as "scopeId", families_json as "familiesJson", state, reason, actor,
  created_at as "createdAt", updated_at as "updatedAt", expires_at as "expiresAt", ended_at as "endedAt", end_reason as "endReason"`

function toOperatorHoldRecord(row: OperatorHoldRow): OperatorHoldRecord {
  const families = row.familiesJson ? JSON.parse(row.familiesJson) : null
  return {
    id: row.id,
    scope: row.scope as OperatorHoldScope,
    scopeId: row.scopeId,
    families: Array.isArray(families) && families.length > 0 ? families.map(String) : null,
    state: row.state as OperatorHoldState,
    reason: row.reason || undefined,
    actor: row.actor,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt || undefined,
    endedAt: row.endedAt || undefined,
    endReason: (row.endReason || undefined) as OperatorHoldEndReason | undefined
  }
}

// Membership is read when a hold is resolved, so a group hold covers workspaces added after it was
// set and stops covering removed ones. An archived group scopes nothing.
const CURRENT_GROUPS_SQLITE = `SELECT m.group_id FROM workspace_group_members m JOIN workspace_groups g ON g.id = m.group_id
      WHERE m.workspace_id = ? AND g.archived_at IS NULL`
const CURRENT_GROUPS_PG = `SELECT m.group_id FROM workspace_group_members m JOIN workspace_groups g ON g.id = m.group_id
      WHERE m.workspace_id = $1 AND g.archived_at IS NULL`

/** Unended holds that can apply to one workspace: runtime holds, its own, and its current groups'. */
export function listWorkspaceOperatorHolds(deps: OperatorHoldsDeps, workspaceId: string): OperatorHoldRecord[] {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('listWorkspaceOperatorHolds called synchronously on Postgres engine. Migrate caller to async.')
  }
  const rows = deps.adapter.requireSqlite().prepare(`
    SELECT ${SELECT_COLUMNS_SQLITE}
    FROM operator_holds
    WHERE ended_at IS NULL AND (scope = 'runtime' OR (scope = 'workspace' AND scope_id = ?)
      OR (scope = 'group' AND scope_id IN (${CURRENT_GROUPS_SQLITE})))
    ORDER BY created_at ASC
  `).all(workspaceId, workspaceId) as OperatorHoldRow[]
  return rows.map(toOperatorHoldRecord)
}

export async function listWorkspaceOperatorHoldsAsync(deps: OperatorHoldsDeps, workspaceId: string): Promise<OperatorHoldRecord[]> {
  if (deps.adapter.engine === 'sqlite') return listWorkspaceOperatorHolds(deps, workspaceId)
  const result = await deps.adapter.requirePostgres().query(`
    SELECT ${SELECT_COLUMNS_PG}
    FROM operator_holds
    WHERE ended_at IS NULL AND (scope = 'runtime' OR (scope = 'workspace' AND scope_id = $1)
      OR (scope = 'group' AND scope_id IN (${CURRENT_GROUPS_PG})))
    ORDER BY created_at ASC
  `, [workspaceId])
  return (result.rows as OperatorHoldRow[]).map(toOperatorHoldRecord)
}

export async function listOperatorHoldsAsync(
  deps: OperatorHoldsDeps,
  opts: { includeEnded?: boolean; limit?: number } = {}
): Promise<OperatorHoldRecord[]> {
  const where = opts.includeEnded ? '' : 'WHERE ended_at IS NULL'
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000))
  if (deps.adapter.engine === 'sqlite') {
    const rows = deps.adapter.requireSqlite().prepare(`
      SELECT ${SELECT_COLUMNS_SQLITE} FROM operator_holds ${where} ORDER BY created_at DESC LIMIT ?
    `).all(limit) as OperatorHoldRow[]
    return rows.map(toOperatorHoldRecord)
  }
  const result = await deps.adapter.requirePostgres().query(`
    SELECT ${SELECT_COLUMNS_PG} FROM operator_holds ${where} ORDER BY created_at DESC LIMIT $1
  `, [limit])
  return (result.rows as OperatorHoldRow[]).map(toOperatorHoldRecord)
}

export async function getOperatorHoldAsync(deps: OperatorHoldsDeps, holdId: string): Promise<OperatorHoldRecord | null> {
  if (deps.adapter.engine === 'sqlite') {
    const row = deps.adapter.requireSqlite().prepare(`SELECT ${SELECT_COLUMNS_SQLITE} FROM operator_holds WHERE id = ?`).get(holdId) as OperatorHoldRow | undefined
    return row ? toOperatorHoldRecord(row) : null
  }
  const result = await deps.adapter.requirePostgres().query(`SELECT ${SELECT_COLUMNS_PG} FROM operator_holds WHERE id = $1`, [holdId])
  return result.rows[0] ? toOperatorHoldRecord(result.rows[0] as OperatorHoldRow) : null
}

export async function insertOperatorHoldAsync(deps: OperatorHoldsDeps, input: {
  scope: OperatorHoldScope
  scopeId: string | null
  families: string[] | null
  reason?: string
  actor: string
  expiresAt?: string
}): Promise<OperatorHoldRecord> {
  const id = randomUUID()
  const now = new Date().toISOString()
  const familiesJson = input.families && input.families.length > 0 ? JSON.stringify(input.families) : null
  const values = [id, input.scope, input.scopeId, familiesJson, 'draining', input.reason || null, input.actor, now, now, input.expiresAt || null]
  if (input.scope === 'group') {
    await insertGroupHoldAsync(deps, values, input.scopeId || '')
  } else if (deps.adapter.engine === 'sqlite') {
    deps.adapter.requireSqlite().prepare(`
      INSERT INTO operator_holds (id, scope, scope_id, families_json, state, reason, actor, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...values)
  } else {
    await deps.adapter.requirePostgres().query(`
      INSERT INTO operator_holds (id, scope, scope_id, families_json, state, reason, actor, created_at, updated_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    `, values)
  }
  const created = await getOperatorHoldAsync(deps, id)
  if (!created) throw new Error(`Unable to load created operator hold: ${id}`)
  return created
}

function archivedGroupHoldError(groupId: string): Error {
  return new Error(`Workspace group ${groupId} is archived or missing; restore it before holding it.`)
}

/**
 * A group hold is inserted only while its group is active, serialized with archiving on the group
 * row: SQLite checks and inserts in one statement; PostgreSQL holds the row lock for the transaction.
 */
async function insertGroupHoldAsync(deps: OperatorHoldsDeps, values: unknown[], groupId: string): Promise<void> {
  if (deps.adapter.engine === 'sqlite') {
    const inserted = deps.adapter.requireSqlite().prepare(`
      INSERT INTO operator_holds (id, scope, scope_id, families_json, state, reason, actor, created_at, updated_at, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM workspace_groups WHERE id = ? AND archived_at IS NULL)
    `).run(...values, groupId).changes
    if (inserted === 0) throw archivedGroupHoldError(groupId)
    return
  }
  const client = await deps.adapter.requirePostgres().connect()
  try {
    await client.query('BEGIN')
    const group = await client.query('SELECT archived_at FROM workspace_groups WHERE id = $1 FOR UPDATE', [groupId])
    if (group.rows.length === 0 || group.rows[0].archived_at) throw archivedGroupHoldError(groupId)
    await client.query(`
      INSERT INTO operator_holds (id, scope, scope_id, families_json, state, reason, actor, created_at, updated_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    `, values)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

/** Ends one unended hold. Returns null when it was already ended, so a race cannot end it twice. */
export async function endOperatorHoldAsync(
  deps: OperatorHoldsDeps,
  holdId: string,
  endReason: OperatorHoldEndReason
): Promise<OperatorHoldRecord | null> {
  const now = new Date().toISOString()
  let changed = 0
  if (deps.adapter.engine === 'sqlite') {
    changed = deps.adapter.requireSqlite().prepare(`
      UPDATE operator_holds SET ended_at = ?, end_reason = ?, updated_at = ? WHERE id = ? AND ended_at IS NULL
    `).run(now, endReason, now, holdId).changes
  } else {
    const result = await deps.adapter.requirePostgres().query(`
      UPDATE operator_holds SET ended_at = $1, end_reason = $2, updated_at = $3 WHERE id = $4 AND ended_at IS NULL
    `, [now, endReason, now, holdId])
    changed = result.rowCount ?? 0
  }
  return changed > 0 ? getOperatorHoldAsync(deps, holdId) : null
}

/** Moves a draining hold to paused. Returns null when it is no longer an unended draining hold. */
export async function markOperatorHoldPausedAsync(deps: OperatorHoldsDeps, holdId: string): Promise<OperatorHoldRecord | null> {
  const now = new Date().toISOString()
  let changed = 0
  if (deps.adapter.engine === 'sqlite') {
    changed = deps.adapter.requireSqlite().prepare(`
      UPDATE operator_holds SET state = 'paused', updated_at = ? WHERE id = ? AND ended_at IS NULL AND state = 'draining'
    `).run(now, holdId).changes
  } else {
    const result = await deps.adapter.requirePostgres().query(`
      UPDATE operator_holds SET state = 'paused', updated_at = $1 WHERE id = $2 AND ended_at IS NULL AND state = 'draining'
    `, [now, holdId])
    changed = result.rowCount ?? 0
  }
  return changed > 0 ? getOperatorHoldAsync(deps, holdId) : null
}

export interface InFlightTaskRow {
  id: string
  listId: string
  status: string
  assignedAgentId?: string
  workspaceId?: string
}

export async function listInFlightTasksAsync(deps: OperatorHoldsDeps): Promise<InFlightTaskRow[]> {
  const statuses = [...IN_FLIGHT_TASK_STATUSES]
  // Holds are runtime-wide, including groups across namespaces. Count each live workspace's
  // canonical task list, not arbitrary lists or archived work. The durable list binding, rather
  // than caller-written metadata.workspaceId, determines which workspace a task belongs to.
  let rows: Array<{ id: string; listId: string; status: string; metadataJson: string | null; workspaceId: string }>
  if (deps.adapter.engine === 'sqlite') {
    rows = deps.adapter.requireSqlite().prepare(`
      SELECT t.id, t.list_id as listId, t.status, t.metadata_json as metadataJson, w.id as workspaceId
      FROM tasks t JOIN workspaces w ON t.list_id = w.namespace || '::workspace-' || w.id
      WHERE t.status IN (?, ?, ?) AND w.status <> 'archived'
    `).all(...statuses) as typeof rows
  } else {
    const result = await deps.adapter.requirePostgres().query(`
      SELECT t.id, t.list_id as "listId", t.status, t.metadata_json as "metadataJson", w.id as "workspaceId"
      FROM tasks t JOIN workspaces w ON t.list_id = w.namespace || '::workspace-' || w.id
      WHERE t.status = ANY($1) AND w.status <> 'archived'
    `, [statuses])
    rows = result.rows
  }
  return rows.map(row => {
    const metadata = parseJsonObject(row.metadataJson) || {}
    const assignedAgentId = typeof metadata.assignedAgentId === 'string' ? metadata.assignedAgentId : undefined
    return { id: row.id, listId: row.listId, status: row.status, assignedAgentId, workspaceId: row.workspaceId }
  })
}

/**
 * In-flight work a draining hold is still waiting for. A task whose assignee family is unknown is
 * counted for every family hold: settling early would turn a drain into a pause over live work.
 */
export function countHoldInFlightTasks(
  hold: OperatorHoldRecord,
  tasks: InFlightTaskRow[],
  familyOfAgent: (agentId: string) => string | undefined,
  groupMembers: (groupId: string) => readonly string[] = () => []
): number {
  const members = hold.scope === 'group' && hold.scopeId ? new Set(groupMembers(hold.scopeId)) : null
  return tasks.filter(task => {
    if (hold.scope === 'workspace' && task.workspaceId !== hold.scopeId) return false
    if (members && (!task.workspaceId || !members.has(task.workspaceId))) return false
    if (!hold.families) return true
    const family = task.assignedAgentId ? familyOfAgent(task.assignedAgentId) : undefined
    return !family || hold.families.includes(family)
  }).length
}

export interface OperatorHoldAuthorityInput {
  scope: OperatorHoldScope
  workspaceId?: string | null
  /** Verified operator boundary: the operator HTTP header or the local CLI. Never parsed from tool input. */
  operatorBoundary?: boolean
  actor?: { id: string; workspaceId: string; isLead?: boolean } | null
}

/**
 * A verified operator may set or end any hold. A lead may set or end only its own workspace's
 * hold: runtime and group holds pause several workspaces, so leading one workspace is not enough
 * to start one or to lift one the operator set.
 */
export function isOperatorHoldAuthorized(input: OperatorHoldAuthorityInput): boolean {
  if (input.operatorBoundary === true) return true
  const actor = input.actor
  if (!actor?.isLead || input.scope !== 'workspace') return false
  return Boolean(input.workspaceId) && actor.workspaceId === input.workspaceId
}

export function assertOperatorHoldAuthority(input: OperatorHoldAuthorityInput): void {
  if (!isOperatorHoldAuthorized(input)) {
    throw new Error(input.scope !== 'workspace'
      ? `Operator authority (HTTP operator header or local CLI) is required to set or end a ${input.scope} hold.`
      : `Operator authority or the lead of workspace ${input.workspaceId || '(none)'} is required to set or end its hold.`)
  }
}
