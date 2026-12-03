import { randomUUID } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'

// A workspace group is an operator-managed collection of workspaces, used to scope operator holds.
// It is not the namespace: a namespace is the data-isolation partition a workspace lives in, while a
// workspace may belong to any number of groups across namespaces. Groups are archived, never
// deleted, and nothing about a group cascades into its workspaces, tasks, memory or history.

export interface WorkspaceGroupRecord {
  id: string
  title: string
  archivedAt?: string
  createdAt: string
  updatedAt: string
  createdBy: string
  memberWorkspaceIds: string[]
}

export interface WorkspaceGroupsDeps {
  adapter: StorageAdapter
}

interface GroupRow {
  id: string
  title: string
  archivedAt: string | null
  createdAt: string
  updatedAt: string
  createdBy: string
}

const GROUP_COLUMNS_SQLITE = 'id, title, archived_at as archivedAt, created_at as createdAt, updated_at as updatedAt, created_by as createdBy'
const GROUP_COLUMNS_PG = 'id, title, archived_at as "archivedAt", created_at as "createdAt", updated_at as "updatedAt", created_by as "createdBy"'

function toRecord(row: GroupRow, members: string[]): WorkspaceGroupRecord {
  return {
    id: row.id,
    title: row.title,
    archivedAt: row.archivedAt || undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: row.createdBy,
    memberWorkspaceIds: members
  }
}

function normalizeTitle(title: string): string {
  const trimmed = title.trim()
  if (!trimmed) throw new Error('A workspace group needs a title.')
  if (trimmed.length > 120) throw new Error('A workspace group title must be at most 120 characters.')
  return trimmed
}

async function membersByGroupAsync(deps: WorkspaceGroupsDeps, groupIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  for (const id of groupIds) out.set(id, [])
  if (groupIds.length === 0) return out
  let rows: Array<{ groupId: string; workspaceId: string }>
  if (deps.adapter.engine === 'sqlite') {
    const placeholders = groupIds.map(() => '?').join(', ')
    rows = deps.adapter.requireSqlite().prepare(`
      SELECT group_id as groupId, workspace_id as workspaceId FROM workspace_group_members
      WHERE group_id IN (${placeholders}) ORDER BY added_at ASC, workspace_id ASC
    `).all(...groupIds) as typeof rows
  } else {
    const result = await deps.adapter.requirePostgres().query(`
      SELECT group_id as "groupId", workspace_id as "workspaceId" FROM workspace_group_members
      WHERE group_id = ANY($1) ORDER BY added_at ASC, workspace_id ASC
    `, [groupIds])
    rows = result.rows
  }
  for (const row of rows) out.get(row.groupId)?.push(row.workspaceId)
  return out
}

export async function listWorkspaceGroupsAsync(
  deps: WorkspaceGroupsDeps,
  opts: { includeArchived?: boolean } = {}
): Promise<WorkspaceGroupRecord[]> {
  const where = opts.includeArchived ? '' : 'WHERE archived_at IS NULL'
  let rows: GroupRow[]
  if (deps.adapter.engine === 'sqlite') {
    rows = deps.adapter.requireSqlite().prepare(`SELECT ${GROUP_COLUMNS_SQLITE} FROM workspace_groups ${where} ORDER BY title ASC, id ASC`).all() as GroupRow[]
  } else {
    rows = (await deps.adapter.requirePostgres().query(`SELECT ${GROUP_COLUMNS_PG} FROM workspace_groups ${where} ORDER BY title ASC, id ASC`)).rows
  }
  const members = await membersByGroupAsync(deps, rows.map((row) => row.id))
  return rows.map((row) => toRecord(row, members.get(row.id) || []))
}

export async function getWorkspaceGroupAsync(deps: WorkspaceGroupsDeps, groupId: string): Promise<WorkspaceGroupRecord | null> {
  let row: GroupRow | undefined
  if (deps.adapter.engine === 'sqlite') {
    row = deps.adapter.requireSqlite().prepare(`SELECT ${GROUP_COLUMNS_SQLITE} FROM workspace_groups WHERE id = ?`).get(groupId) as GroupRow | undefined
  } else {
    row = (await deps.adapter.requirePostgres().query(`SELECT ${GROUP_COLUMNS_PG} FROM workspace_groups WHERE id = $1`, [groupId])).rows[0]
  }
  if (!row) return null
  const members = await membersByGroupAsync(deps, [row.id])
  return toRecord(row, members.get(row.id) || [])
}

/** Groups a workspace belongs to, archived ones included so callers can decide what applies. */
export async function listGroupIdsForWorkspaceAsync(deps: WorkspaceGroupsDeps, workspaceId: string): Promise<string[]> {
  if (deps.adapter.engine === 'sqlite') {
    const rows = deps.adapter.requireSqlite().prepare('SELECT group_id as groupId FROM workspace_group_members WHERE workspace_id = ?').all(workspaceId) as Array<{ groupId: string }>
    return rows.map((row) => row.groupId)
  }
  const result = await deps.adapter.requirePostgres().query('SELECT group_id as "groupId" FROM workspace_group_members WHERE workspace_id = $1', [workspaceId])
  return result.rows.map((row: { groupId: string }) => row.groupId)
}

export async function createWorkspaceGroupAsync(deps: WorkspaceGroupsDeps, input: {
  title: string
  memberWorkspaceIds?: string[]
  actor: string
}): Promise<WorkspaceGroupRecord> {
  const id = randomUUID()
  const title = normalizeTitle(input.title)
  const now = new Date().toISOString()
  const members = [...new Set((input.memberWorkspaceIds || []).map((value) => value.trim()).filter(Boolean))]
  if (deps.adapter.engine === 'sqlite') {
    const sqlite = deps.adapter.requireSqlite()
    sqlite.transaction(() => {
      sqlite.prepare('INSERT INTO workspace_groups (id, title, archived_at, created_at, updated_at, created_by) VALUES (?, ?, NULL, ?, ?, ?)').run(id, title, now, now, input.actor)
      const add = sqlite.prepare('INSERT INTO workspace_group_members (group_id, workspace_id, added_at, added_by) VALUES (?, ?, ?, ?)')
      for (const workspaceId of members) add.run(id, workspaceId, now, input.actor)
    })()
  } else {
    const client = await deps.adapter.requirePostgres().connect()
    try {
      await client.query('BEGIN')
      await client.query('INSERT INTO workspace_groups (id, title, archived_at, created_at, updated_at, created_by) VALUES ($1, $2, NULL, $3, $4, $5)', [id, title, now, now, input.actor])
      for (const workspaceId of members) {
        await client.query('INSERT INTO workspace_group_members (group_id, workspace_id, added_at, added_by) VALUES ($1, $2, $3, $4)', [id, workspaceId, now, input.actor])
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
  const created = await getWorkspaceGroupAsync(deps, id)
  if (!created) throw new Error(`Unable to load created workspace group: ${id}`)
  return created
}

async function runUpdate(deps: WorkspaceGroupsDeps, sqliteSql: string, pgSql: string, params: unknown[]): Promise<number> {
  if (deps.adapter.engine === 'sqlite') return deps.adapter.requireSqlite().prepare(sqliteSql).run(...params).changes
  const result = await deps.adapter.requirePostgres().query(pgSql, params)
  return result.rowCount ?? 0
}

export async function renameWorkspaceGroupAsync(deps: WorkspaceGroupsDeps, groupId: string, title: string): Promise<boolean> {
  const now = new Date().toISOString()
  const changed = await runUpdate(deps,
    'UPDATE workspace_groups SET title = ?, updated_at = ? WHERE id = ?',
    'UPDATE workspace_groups SET title = $1, updated_at = $2 WHERE id = $3',
    [normalizeTitle(title), now, groupId])
  return changed > 0
}

function activeGroupHoldError(groupId: string, holdIds: string[]): Error {
  return new Error(`Workspace group ${groupId} has an active hold (${holdIds.join(', ')}); end the hold before archiving the group.`)
}

/**
 * Archiving and starting a group hold serialize on the group row, so a hold can never end up on an
 * archived group (where it would hold nobody). SQLite does the check and the write in one statement;
 * PostgreSQL locks the row for the transaction, as insertOperatorHoldAsync does for a group hold.
 */
async function archiveWorkspaceGroupAsync(deps: WorkspaceGroupsDeps, groupId: string, now: string): Promise<boolean> {
  if (deps.adapter.engine === 'sqlite') {
    const sqlite = deps.adapter.requireSqlite()
    const changed = sqlite.prepare(`
      UPDATE workspace_groups SET archived_at = ?, updated_at = ?
      WHERE id = ? AND archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM operator_holds WHERE scope = 'group' AND scope_id = ? AND ended_at IS NULL)
    `).run(now, now, groupId, groupId).changes
    if (changed > 0) return true
    const holds = sqlite.prepare("SELECT id FROM operator_holds WHERE scope = 'group' AND scope_id = ? AND ended_at IS NULL").all(groupId) as Array<{ id: string }>
    if (holds.length > 0) throw activeGroupHoldError(groupId, holds.map((hold) => hold.id))
    return false
  }
  const client = await deps.adapter.requirePostgres().connect()
  try {
    await client.query('BEGIN')
    const group = await client.query('SELECT archived_at FROM workspace_groups WHERE id = $1 FOR UPDATE', [groupId])
    if (group.rows.length === 0 || group.rows[0].archived_at) {
      await client.query('COMMIT')
      return false
    }
    const holds = await client.query("SELECT id FROM operator_holds WHERE scope = 'group' AND scope_id = $1 AND ended_at IS NULL", [groupId])
    if (holds.rows.length > 0) throw activeGroupHoldError(groupId, holds.rows.map((row) => String(row.id)))
    await client.query('UPDATE workspace_groups SET archived_at = $1, updated_at = $2 WHERE id = $3', [now, now, groupId])
    await client.query('COMMIT')
    return true
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function setWorkspaceGroupArchivedAsync(deps: WorkspaceGroupsDeps, groupId: string, archived: boolean): Promise<boolean> {
  const now = new Date().toISOString()
  const changed = archived
    ? (await archiveWorkspaceGroupAsync(deps, groupId, now) ? 1 : 0)
    : await runUpdate(deps,
      'UPDATE workspace_groups SET archived_at = NULL, updated_at = ? WHERE id = ? AND archived_at IS NOT NULL',
      'UPDATE workspace_groups SET archived_at = NULL, updated_at = $1 WHERE id = $2 AND archived_at IS NOT NULL',
      [now, groupId])
  return changed > 0
}

/** Returns false when the workspace was already a member. */
export async function addWorkspaceGroupMemberAsync(deps: WorkspaceGroupsDeps, groupId: string, workspaceId: string, actor: string): Promise<boolean> {
  const now = new Date().toISOString()
  if (deps.adapter.engine === 'sqlite') {
    return deps.adapter.requireSqlite().prepare(
      'INSERT OR IGNORE INTO workspace_group_members (group_id, workspace_id, added_at, added_by) VALUES (?, ?, ?, ?)'
    ).run(groupId, workspaceId, now, actor).changes > 0
  }
  const result = await deps.adapter.requirePostgres().query(
    'INSERT INTO workspace_group_members (group_id, workspace_id, added_at, added_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
    [groupId, workspaceId, now, actor])
  return (result.rowCount ?? 0) > 0
}

/** Returns false when the workspace was not a member. */
export async function removeWorkspaceGroupMemberAsync(deps: WorkspaceGroupsDeps, groupId: string, workspaceId: string): Promise<boolean> {
  return (await runUpdate(deps,
    'DELETE FROM workspace_group_members WHERE group_id = ? AND workspace_id = ?',
    'DELETE FROM workspace_group_members WHERE group_id = $1 AND workspace_id = $2',
    [groupId, workspaceId])) > 0
}
