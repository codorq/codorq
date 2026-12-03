// Alert lifecycle for the Operator Feed. Channel history rows on an
// `.../instructions` topic are append-only audit records: nothing ever
// retracts a watchdog or workflow alert once the underlying task moves on.
// This module derives which of those rows are still *current* from the task's
// present status, so the feed can show a bounded active set while keeping the
// full history untouched.

import { classifyWorkflowRefusal, type WorkflowRefusalClass } from './workflow-refusal.js'
import { isOperatorActionRoute } from '../shared-operator-action-routes.js'

export interface OperatorFeedRow {
  topic: string
  sender?: string
  message?: string
  timestamp: string
  metadata?: Record<string, unknown>
}

export interface OperatorFeedTaskState {
  status: string
  updatedAt?: string
  lastTransition?: { at: string; from: string; to: string; actorAgentId?: string }
}

// A refused task write, as the feed reports it: who refused it is in the row; this says whether it
// is the operator's concern and whether the task has moved on since.
export interface OperatorFeedRefusal {
  class: WorkflowRefusalClass
  mutated: false
  // A successful matching transition by the refused actor occurred after this refusal.
  resolved: boolean
  correctedAt?: string
}

export interface OperatorFeedHistoryRow extends OperatorFeedRow {
  refusal?: OperatorFeedRefusal
}

export interface OperatorFeedActiveAlert extends OperatorFeedRow {
  alert: {
    key: string
    // Older rows for the same task/cause that this one supersedes.
    supersededCount: number
    taskStatus?: string
  }
}

export interface OperatorFeedPartition {
  active: OperatorFeedActiveAlert[]
  history: OperatorFeedHistoryRow[]
}

export const OPERATOR_FEED_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000

const TERMINAL_STATUSES = new Set(['done', 'cancelled'])

// Task statuses in which an alert of the given kind still describes the
// current situation. Once the task leaves this set the alert is history.
const ALERT_KIND_ACTIVE_STATUSES: Record<string, ReadonlySet<string>> = {
  stale_in_progress: new Set(['in_progress']),
  session_watchdog: new Set(['in_progress']),
  worktree_discipline_warning: new Set(['ready_for_review', 'review_in_progress']),
  assignment: new Set(['ready'])
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

const KNOWN_TASKLESS_KINDS = new Set([
  'status', 'notice', 'technical_notice', 'trace', 'handoff', 'question', 'approval',
  ...Object.keys(ALERT_KIND_ACTIVE_STATUSES)
])

function hasTasklessOperatorReason(row: OperatorFeedHistoryRow): boolean {
  // Reuse refusal classification, including its conservative treatment of unknown denials.
  if (row.refusal?.class === 'integrity') return true
  const metadata = row.metadata ?? {}
  const kind = readString(metadata.kind)
  if ((metadata.severity === 'high' || metadata.severity === 'critical') && !KNOWN_TASKLESS_KINDS.has(kind ?? '')) return true

  // Audience, sender and alarming prose alone do not request an operator decision. These are
  // the destinations the existing feed can actually render: a route or an approval control.
  if (!readString(row.message)?.trim()) return false
  const approval = metadata.approval as { id?: unknown } | undefined
  if (readString(approval?.id)?.trim()) return true
  const action = metadata.action as { label?: unknown; route?: unknown } | undefined
  return Boolean(readString(action?.label)?.trim() && isOperatorActionRoute(action?.route))
}

function alertKey(row: OperatorFeedRow): string {
  const metadata = row.metadata ?? {}
  const kind = readString(metadata.kind) ?? 'message'
  const taskId = readString(metadata.taskId)
  // Repeated refusals collapse per task and per agent: two agents refused on one task are two causes.
  if (taskId && kind === WORKFLOW_REFUSAL_KIND) return `${kind}:task:${taskId}:actor:${readString(metadata.actorAgentId) ?? ''}:cause:${refusalCause(row)}`
  if (taskId) return `${kind}:task:${taskId}`
  const approval = metadata.approval as { id?: unknown } | undefined
  const approvalId = readString(approval?.id)
  if (approvalId) return `${kind}:approval:${approvalId}`
  const action = metadata.action as { label?: unknown; route?: unknown } | undefined
  if (readString(action?.label)?.trim() && isOperatorActionRoute(action?.route)) return `${kind}:${row.topic}:${row.sender ?? ''}:action:${action?.route}:${action?.label}`
  if (kind === WORKFLOW_REFUSAL_KIND) return `${kind}:${row.topic}:actor:${readString(metadata.actorAgentId) ?? row.sender ?? ''}:cause:${refusalCause(row)}`
  return `${kind}:${row.topic}:${row.sender ?? ''}:cause:${refusalCause(row)}`
}

function isCurrent(
  row: OperatorFeedRow,
  taskState: OperatorFeedTaskState | undefined,
  nowMs: number,
  activeWindowMs: number
): boolean {
  const postedAt = Date.parse(row.timestamp)
  if (!Number.isFinite(postedAt) || nowMs - postedAt > activeWindowMs) return false

  const metadata = row.metadata ?? {}
  const approval = metadata.approval as { resolved?: unknown } | undefined
  if (approval && approval.resolved === true) return false

  const taskId = readString(metadata.taskId)
  if (!taskId) return metadata.resolved !== true
  // An alert about a task we can no longer see cannot be verified as current.
  if (!taskState) return false
  if (TERMINAL_STATUSES.has(taskState.status)) return false

  const kind = readString(metadata.kind)
  const activeStatuses = kind ? ALERT_KIND_ACTIVE_STATUSES[kind] : undefined
  if (activeStatuses) return activeStatuses.has(taskState.status)
  return true
}

const WORKFLOW_REFUSAL_KIND = 'workflow_alert'

/** Rows written before refusals were classified carry only the error text, so classify that. */
function readRefusalClass(row: OperatorFeedRow): WorkflowRefusalClass | undefined {
  const metadata = row.metadata ?? {}
  if (readString(metadata.kind) !== WORKFLOW_REFUSAL_KIND) return undefined
  const stored = (metadata.refusal as { class?: unknown } | undefined)?.class
  // Reclassify historical routine labels: an old broad default must not hide authority denials.
  if (stored === 'integrity') return stored
  return classifyWorkflowRefusal(readString(metadata.error) ?? row.message ?? '').class
}

function refusalCause(row: OperatorFeedRow): string {
  return (readString(row.metadata?.error) ?? row.message ?? '').trim().replace(/\s+/g, ' ')
}

function refusalResolved(row: OperatorFeedRow, taskState: OperatorFeedTaskState | undefined): boolean {
  const transition = taskState?.lastTransition
  const postedAt = Date.parse(row.timestamp)
  const changedAt = transition ? Date.parse(transition.at) : Number.NaN
  if (!transition || !Number.isFinite(postedAt) || !Number.isFinite(changedAt) || changedAt <= postedAt) return false
  if (!transition.actorAgentId || transition.actorAgentId !== readString(row.metadata?.actorAgentId)) return false
  const error = refusalCause(row)
  if (/Git-delivered work moves to tested on QA PASS/i.test(error)) return transition.from === 'qa_in_progress' && transition.to === 'tested'
  if (/metadata\.reviewedCandidate is written by the runtime/i.test(error)) return transition.from === 'review_in_progress' && transition.to === 'ready_for_qa'
  // Unknown causes and unrelated successful writes do not establish a correction.
  return false
}

/**
 * Split operator-facing rows (newest first) into the current active alerts
 * and the untouched history. At most one active alert survives per
 * task/cause: the newest row wins and older repeats count as superseded.
 */
export function partitionOperatorFeed(
  rows: OperatorFeedRow[],
  taskStates: ReadonlyMap<string, OperatorFeedTaskState>,
  options: { now?: number; activeWindowMs?: number } = {}
): OperatorFeedPartition {
  const nowMs = options.now ?? Date.now()
  const activeWindowMs = options.activeWindowMs ?? OPERATOR_FEED_ACTIVE_WINDOW_MS
  const sorted = rows.slice().sort((a, b) => b.timestamp.localeCompare(a.timestamp))

  const history: OperatorFeedHistoryRow[] = sorted.map((row) => {
    const refusalClass = readRefusalClass(row)
    if (!refusalClass) return row
    const taskId = readString(row.metadata?.taskId)
    const taskState = taskId ? taskStates.get(taskId) : undefined
    const resolved = refusalResolved(row, taskState)
    return { ...row, refusal: { class: refusalClass, mutated: false, resolved, ...(resolved ? { correctedAt: taskState?.lastTransition?.at } : {}) } }
  })

  const activeByKey = new Map<string, OperatorFeedActiveAlert>()
  const seenKeys = new Set<string>()
  for (const row of history) {
    // A recoverable refusal is the agent's and its lead's to fix; it stays in history, never in
    // the operator's active actions.
    if (row.refusal?.class === 'recoverable') continue
    // Keep diagnostics in history without letting a newer unrequested notice supersede a
    // real operator request or a material incident from the same sender.
    if (!readString(row.metadata?.taskId) && !hasTasklessOperatorReason(row)) continue
    const key = alertKey(row)
    if (seenKeys.has(key)) {
      const existing = activeByKey.get(key)
      if (existing) existing.alert.supersededCount++
      continue
    }
    seenKeys.add(key)
    const taskId = readString(row.metadata?.taskId)
    const taskState = taskId ? taskStates.get(taskId) : undefined
    if (!isCurrent(row, taskState, nowMs, activeWindowMs)) continue
    activeByKey.set(key, {
      ...row,
      alert: { key, supersededCount: 0, taskStatus: taskState?.status }
    })
  }

  return { active: Array.from(activeByKey.values()), history }
}

export function collectFeedTaskIds(rows: OperatorFeedRow[]): string[] {
  const ids = new Set<string>()
  for (const row of rows) {
    const taskId = readString(row.metadata?.taskId)
    if (taskId) ids.add(taskId)
  }
  return Array.from(ids)
}
