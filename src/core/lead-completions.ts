import type { StorageAdapter } from '../db/adapter.js'

// A task moving into done is something the workspace lead still has to integrate, so the fact is
// kept durably until the lead acknowledges past it (task 05ac7ef0). Recent channel history and a
// capped event scan both lose it once enough newer rows arrive; this record does not.
//
// It is written inside the same transaction as the done transition and stores that transition's
// own workspace ledger event id, so no reader can ever see the done commit without the record
// (finding dac0c330). The current lead acknowledges the specific completion after disposition.
// The task snapshot cursor can advance independently of visible completion bodies.

export interface PendingLeadCompletion {
  taskId: string
  title: string
  status: string
  ledgerEventId: number
  createdAt: string
}

interface SqliteStatementRunner {
  prepare(sql: string): { get(...params: unknown[]): unknown; run(...params: unknown[]): unknown }
}

interface PostgresQueryRunner {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
}

// The task's newest ledger event, which inside the transition's transaction is the done write the
// ledger trigger just appended. Nothing is recorded for a task outside a workspace ledger.
export function recordLeadCompletionInTransactionSync(db: SqliteStatementRunner, workspaceId: string, taskId: string, nowIso: string): void {
  const row = db.prepare(`SELECT id FROM workspace_events WHERE workspace_id = ? AND entity_type = 'tasks' AND entity_id = ?
    ORDER BY id DESC LIMIT 1`).get(workspaceId, taskId) as { id?: number } | undefined
  if (!row?.id) return
  db.prepare(`INSERT INTO lead_completion_attention (workspace_id, task_id, ledger_event_id, created_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id, task_id, ledger_event_id) DO NOTHING`).run(workspaceId, taskId, Number(row.id), nowIso)
}

export async function recordLeadCompletionInTransactionAsync(client: PostgresQueryRunner, workspaceId: string, taskId: string, nowIso: string): Promise<void> {
  await client.query(`INSERT INTO lead_completion_attention (workspace_id, task_id, ledger_event_id, created_at)
    SELECT workspace_id, entity_id, id, $3 FROM workspace_events
    WHERE workspace_id = $1 AND entity_type = 'tasks' AND entity_id = $2
    ORDER BY id DESC LIMIT 1
    ON CONFLICT (workspace_id, task_id, ledger_event_id) DO NOTHING`, [workspaceId, taskId, nowIso])
}

// Keep the newest recorded generation per task. An acknowledged newer completion must not
// resurrect an older one. A reopened task is no longer a completion to integrate.
export async function listUnacknowledgedLeadCompletionsAsync(
  adapter: StorageAdapter,
  workspaceId: string,
  limit?: number
): Promise<PendingLeadCompletion[]> {
  const sql = `SELECT c.task_id AS "taskId", t.title AS "title", t.status AS "status", c.ledger_event_id AS "ledgerEventId", c.created_at AS "createdAt"
    FROM lead_completion_attention c JOIN tasks t ON t.id = c.task_id
    WHERE c.workspace_id = ${adapter.engine === 'sqlite' ? '?' : '$1'} AND c.acknowledged_at IS NULL
      AND t.status IN ('tested', 'done') AND NOT EXISTS (
        SELECT 1 FROM lead_completion_attention newer
        WHERE newer.workspace_id = c.workspace_id AND newer.task_id = c.task_id AND newer.ledger_event_id > c.ledger_event_id
      )
    ORDER BY c.ledger_event_id ASC${limit === undefined ? '' : adapter.engine === 'sqlite' ? ' LIMIT ?' : ' LIMIT $2'}`
  const params = limit === undefined ? [workspaceId] : [workspaceId, limit]
  const rows: Array<any> = adapter.engine === 'sqlite'
    ? adapter.requireSqlite().prepare(sql).all(...params) as Array<any>
    : (await adapter.requirePostgres().query(sql, params)).rows
  return rows.map((row) => ({
    taskId: String(row.taskId),
    title: String(row.title),
    status: String(row.status),
    ledgerEventId: Number(row.ledgerEventId),
    createdAt: String(row.createdAt)
  }))
}

export async function pruneLeadCompletionsAsync(adapter: StorageAdapter, workspaceId: string, cutoffIso: string): Promise<void> {
  const sql = `DELETE FROM lead_completion_attention WHERE workspace_id = ? AND created_at < ? AND (
    NOT EXISTS (SELECT 1 FROM tasks WHERE id = lead_completion_attention.task_id)
    OR (acknowledged_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lead_completion_attention older
      WHERE older.workspace_id = lead_completion_attention.workspace_id
        AND older.task_id = lead_completion_attention.task_id
        AND older.ledger_event_id < lead_completion_attention.ledger_event_id))
    OR EXISTS (SELECT 1 FROM lead_completion_attention newer
      WHERE newer.workspace_id = lead_completion_attention.workspace_id
        AND newer.task_id = lead_completion_attention.task_id
        AND newer.ledger_event_id > lead_completion_attention.ledger_event_id)
  )`
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(sql).run(workspaceId, cutoffIso)
    return
  }
  await adapter.requirePostgres().query(sql.replace('workspace_id = ?', 'workspace_id = $1').replace('created_at < ?', 'created_at < $2'), [workspaceId, cutoffIso])
}

/** Acknowledge only exact completion ids, and only while this actor is the current lead. */
export async function acknowledgeLeadCompletionsAsync(
  adapter: StorageAdapter,
  workspaceId: string,
  leadAgentId: string,
  eventIds: readonly number[]
): Promise<void> {
  const ids = [...new Set(eventIds.filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, 100)
  if (!ids.length) return
  const sql = `UPDATE lead_completion_attention SET acknowledged_at = ?, acknowledged_by = ?
    WHERE workspace_id = ? AND acknowledged_at IS NULL AND ledger_event_id IN (${ids.map(() => '?').join(', ')})
      AND EXISTS (SELECT 1 FROM workspaces WHERE id = lead_completion_attention.workspace_id AND lead_agent_id = ?)`
  const params = [new Date().toISOString(), leadAgentId, workspaceId, ...ids, leadAgentId]
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(sql).run(...params)
  } else {
    let parameter = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++parameter}`), params)
  }
}

export function pendingLeadCompletionReasons(completions: PendingLeadCompletion[]): string[] {
  const reasons = completions.slice(0, 10).map(completion => `integration pending: ${completion.taskId} at ledger event ${completion.ledgerEventId}`)
  if (completions.length > 10) reasons.push(`integration pending: ${completions.length} total candidates awaiting lead acknowledgement`)
  return reasons
}

/**
 * A completion the lead must act on (task f83b1e7b): a QA PASS into `tested` (integration needed),
 * or any other close into `done` (non-Git completion, summary close). The lead's own
 * `tested -> done` close is the integration result itself, not a new completion to integrate.
 */
export function isLeadCompletionTransition(from: string, to: string): boolean {
  if (to === 'tested') return from !== 'tested'
  if (to === 'done') return from !== 'done' && from !== 'tested'
  return false
}
