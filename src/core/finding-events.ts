// Review-finding task-event recorders extracted from the service findingsDeps getter (task 4a5b9874,
// design 052eb33b next slice 2). They record the opened and status-change task events, refresh
// dependent integration source actors, and prune correction state when a finding leaves open.
// Every effect goes through the explicit ports below; the tasks-crud refresh is a narrow callback
// so this module imports neither tasks-crud nor the service facade at runtime.
import type pg from 'pg'
import type { SqliteHandle, StorageAdapter } from '../db/adapter.js'
import { isTerminalTaskStatus } from '../tasks/status.js'
import * as findingRouting from './finding-routing.js'
import type { ReviewFindingRecord } from './findings.js'
import type { TaskRecord } from './task-record-types.js'

function prunedMetadata(raw: string | null, status: TaskRecord['status'], findingId: string, nextGeneration?: string): string | null {
  const metadata = raw ? JSON.parse(raw) as Record<string, unknown> : undefined
  const correction = findingRouting.pruneFindingCorrectionGeneration(metadata, findingId, nextGeneration)
  const next = isTerminalTaskStatus(status) ? findingRouting.pruneOpenFindingTerminalAlert(correction, findingId) : correction
  return next === metadata ? null : JSON.stringify(next)
}

function nextTaskTimestamp(updatedAt: string): string {
  const observedMs = Date.parse(updatedAt)
  return new Date(Number.isFinite(observedMs) ? Math.max(Date.now(), observedMs + 1) : Date.now()).toISOString()
}

// Caller must hold the task finding-state transaction and perform this in the
// same commit as the close. Never run this from a deferred event callback.
export function pruneClosedFindingSqlite(db: SqliteHandle, finding: ReviewFindingRecord): void {
  if (!db.inTransaction) throw new Error('finding_state_transaction_required')
  const latest = db.prepare('SELECT status, metadata_json AS metadata, updated_at AS updatedAt, CAST(finding_generation AS TEXT) AS generation FROM tasks WHERE id = ?').get(finding.taskId) as { status: TaskRecord['status']; metadata: string | null; updatedAt: string; generation: string } | undefined
  if (!latest) throw new Error('finding_prune_reconciliation_failed')
  const nextGen = (BigInt(latest.generation) + 1n).toString()
  const metadata = prunedMetadata(latest.metadata, latest.status, finding.id, nextGen)
  if (metadata === null) return
  const result = db.prepare('UPDATE tasks SET metadata_json = ?, updated_at = ? WHERE id = ?').run(metadata, nextTaskTimestamp(latest.updatedAt), finding.taskId)
  if (result.changes !== 1) throw new Error('finding_prune_reconciliation_failed')
}

export async function pruneClosedFindingPostgres(client: pg.PoolClient, finding: ReviewFindingRecord): Promise<void> {
  const result = await client.query<{ status: TaskRecord['status']; metadata: string | null; updatedAt: string; generation: string }>(
    `SELECT status, metadata_json AS metadata, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt", finding_generation::text AS generation FROM tasks WHERE id = $1`, [finding.taskId]
  )
  const latest = result.rows[0]
  if (!latest) throw new Error('finding_prune_reconciliation_failed')
  const nextGen = (BigInt(latest.generation) + 1n).toString()
  const metadata = prunedMetadata(latest.metadata, latest.status, finding.id, nextGen)
  if (metadata === null) return
  const updated = await client.query('UPDATE tasks SET metadata_json = $1, updated_at = $2 WHERE id = $3', [metadata, nextTaskTimestamp(latest.updatedAt), finding.taskId])
  if (updated.rowCount !== 1) throw new Error('finding_prune_reconciliation_failed')
}

export interface FindingEventDeps {
  getAdapter: () => StorageAdapter
  getTaskById: (taskId: string) => TaskRecord | null
  getTaskByIdAsync: (taskId: string) => Promise<TaskRecord | null>
  insertTaskEvent: (listId: string, taskId: string | undefined, eventType: string, actorAgent?: string, payload?: Record<string, unknown>, actorAgentId?: string) => void
  insertTaskEventAsync: (listId: string, taskId: string | undefined, eventType: string, actorAgent?: string, payload?: Record<string, unknown>, actorAgentId?: string) => Promise<void>
  refreshDependentIntegrationSourceActorsSync: (sourceTaskId: string, listId: string, now: string, actorAgentId?: string) => unknown
  refreshDependentIntegrationSourceActorsAsync: (sourceTaskId: string, listId: string, now: string, actorAgentId?: string) => Promise<unknown>
  invalidateCaches: (workspaceId?: string) => void
}

export function recordReviewFindingOpened(deps: FindingEventDeps, finding: ReviewFindingRecord, occurredAt: string): void {
  const task = deps.getTaskById(finding.taskId)
  if (!task) return
  deps.insertTaskEvent(task.listId, finding.taskId, 'review_finding_opened', finding.authorAgentId, {
    findingId: finding.id,
    status: finding.status,
    finding: {
      severity: finding.severity,
      title: finding.title,
      detail: finding.detail,
      blocking: finding.blocking
    },
    occurredAt
  }, finding.authorAgentId)
  deps.refreshDependentIntegrationSourceActorsSync(
    task.id,
    task.listId,
    occurredAt,
    finding.authorAgentId
  )
}

export async function recordReviewFindingOpenedAsync(deps: FindingEventDeps, finding: ReviewFindingRecord, occurredAt: string): Promise<void> {
  const task = await deps.getTaskByIdAsync(finding.taskId)
  if (!task) return
  await deps.insertTaskEventAsync(task.listId, finding.taskId, 'review_finding_opened', finding.authorAgentId, {
    findingId: finding.id,
    status: finding.status,
    finding: {
      severity: finding.severity,
      title: finding.title,
      detail: finding.detail,
      blocking: finding.blocking
    },
    occurredAt
  }, finding.authorAgentId)
  await deps.refreshDependentIntegrationSourceActorsAsync(
    task.id,
    task.listId,
    occurredAt,
    finding.authorAgentId
  )
}

export function recordReviewFindingStatusTransition(
  deps: FindingEventDeps,
  finding: ReviewFindingRecord,
  fromStatus: ReviewFindingRecord['status'],
  actorAgentId: string | undefined,
  occurredAt: string,
  expectedGeneration?: string
): void {
  if (deps.getAdapter().engine !== 'sqlite') throw new Error('finding_status_sync_postgres_unsupported')
  const task = deps.getTaskById(finding.taskId)
  if (!task) return
  deps.insertTaskEvent(task.listId, finding.taskId, 'review_finding_status_updated', actorAgentId, {
    findingId: finding.id,
    status: { from: fromStatus, to: finding.status },
    finding: { severity: finding.severity, title: finding.title, detail: finding.detail, blocking: finding.blocking },
    occurredAt
  }, actorAgentId)
}

export async function recordReviewFindingStatusTransitionAsync(
  deps: FindingEventDeps,
  finding: ReviewFindingRecord,
  fromStatus: ReviewFindingRecord['status'],
  actorAgentId: string | undefined,
  occurredAt: string,
  expectedGeneration?: string
): Promise<void> {
  if (deps.getAdapter().engine === 'sqlite') {
    return recordReviewFindingStatusTransition(deps, finding, fromStatus, actorAgentId, occurredAt, expectedGeneration)
  }
  const task = await deps.getTaskByIdAsync(finding.taskId)
  if (!task) return
  await deps.insertTaskEventAsync(task.listId, finding.taskId, 'review_finding_status_updated', actorAgentId, {
    findingId: finding.id,
    status: { from: fromStatus, to: finding.status },
    finding: { severity: finding.severity, title: finding.title, detail: finding.detail, blocking: finding.blocking },
    occurredAt
  }, actorAgentId)
}
