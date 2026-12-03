// Pure projections behind the Cockpit essentials bands (task 9074a25f, audit d4e8cbf2 section 9).
// No React/DOM so the bounding, ordering and drilldown predicates are unit-testable. Every band
// shows at most BAND_ROW_LIMIT rows and reports its true total, never a count of the visible rows.

import {
  executableLeaves,
  FLOW_STAGES,
  observedExecutionState,
  projectTaskSnapshot,
  type FlowKpis,
  type FlowStage
} from '../../../src/core/task-metrics.js'
import type { TaskNode, WorkspaceSummary } from '../types.js'
import { buildOperatorInbox, type InboxItem } from './operator-inbox.js'
import type { Approval, AttentionResponse } from './types.js'

export const BAND_ROW_LIMIT = 5
export const ACTIVE_CLAIM_STATUSES = ['in_progress', 'review_in_progress', 'qa_in_progress'] as const

export type Band<T> = { total: number; rows: T[] }

export function boundBand<T>(items: readonly T[], total = items.length): Band<T> {
  return { total: Math.max(total, items.length), rows: items.slice(0, BAND_ROW_LIMIT) }
}

export type SignalBands = {
  needsYou: Band<InboxItem>
  leadHandling: Band<InboxItem>
  /** Operator decisions tied to a task outside the release scope. */
  hiddenOutOfScope: number
  /** Lead-queue items tied to a task outside the release scope. */
  leadHiddenOutOfScope: number
}

export type SignalLists = { needsYou: InboxItem[]; leadHandling: InboxItem[]; hiddenOutOfScope: number; leadHiddenOutOfScope: number }

/**
 * Needs you is only the server's operator-required classification, decisions and clarifications
 * alike; lead runtime work goes to the Lead list and is never promoted for urgency. A release
 * scope keeps only signals whose task is in it and reports the task-less workspace-wide ones it
 * cannot place. The bands and their View all lists both come from here, so a band's total is
 * exactly the length of the list it opens (task 9074a25f).
 */
export function projectSignalLists(
  attention: AttentionResponse,
  scopeWorkspaceId?: string,
  scopeTaskIds?: ReadonlySet<string> | null,
  resolvedApprovals?: ReadonlyMap<string, Approval>
): SignalLists {
  // An item tied to no task (an approval, an agent or workspace decision) is workspace-wide: a
  // release scope keeps it visible, labelled, rather than hiding a decision the operator owes.
  // Only items tied to a task outside the release are left out, and they are counted per list.
  const inScope = (taskId?: string) => !scopeTaskIds || !taskId || scopeTaskIds.has(taskId)
  const outOfScope = (taskId?: string) => Boolean(scopeTaskIds && taskId && !scopeTaskIds.has(taskId))
  // A scoped page never shows another workspace's signal, even if the response carried one.
  const signals = scopeWorkspaceId ? attention.signals.filter((signal) => signal.workspaceId === scopeWorkspaceId) : attention.signals
  const inbox = buildOperatorInbox({ signals, scopeWorkspaceId })
  const pendingActions = inbox.actionRequired.filter((item) => !item.approval || !resolvedApprovals?.has(item.approval.id))
  return {
    needsYou: pendingActions.filter((item) => inScope(item.taskId)),
    leadHandling: inbox.leadRuntimeQueue.filter((item) => inScope(item.taskId)),
    hiddenOutOfScope: pendingActions.filter((item) => outOfScope(item.taskId)).length,
    leadHiddenOutOfScope: inbox.leadRuntimeQueue.filter((item) => outOfScope(item.taskId)).length
  }
}

export function projectSignalBands(
  attention: AttentionResponse,
  scopeWorkspaceId?: string,
  scopeTaskIds?: ReadonlySet<string> | null,
  resolvedApprovals?: ReadonlyMap<string, Approval>
): SignalBands {
  const lists = projectSignalLists(attention, scopeWorkspaceId, scopeTaskIds, resolvedApprovals)
  return {
    needsYou: boundBand(lists.needsYou),
    leadHandling: boundBand(lists.leadHandling),
    hiddenOutOfScope: lists.hiddenOutOfScope,
    leadHiddenOutOfScope: lists.leadHiddenOutOfScope
  }
}

export type ExecutionRow = {
  taskId: string
  title: string
  status: string
  assignedAgentId?: string
  /** Latest task-linked evidence, or the claim time when none was recorded. */
  sinceAt?: string
}

export type ExecutionBands = {
  stalled: Band<ExecutionRow>
  executing: Band<ExecutionRow>
  claims: number
}

const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined

function executionRow(task: TaskNode): ExecutionRow {
  const execution = task.metadata?.execution as Record<string, unknown> | undefined
  return {
    taskId: task.id,
    title: task.title,
    status: task.status,
    assignedAgentId: text(task.metadata?.assignedAgentId),
    sinceAt: text(execution?.lastActivityAt) ?? text(execution?.firstWorkEvidenceAt) ?? text(execution?.inProgressSince)
  }
}

const sinceMs = (row: ExecutionRow) => row.sinceAt ? Date.parse(row.sinceAt) : Number.NaN

/**
 * The same leaf classifier and window as the Tasks execution filter the bands drill into, so the
 * band total and the View all list agree. Stalled rows show the longest-silent first; executing
 * rows the most recent evidence first.
 */
export function projectExecutionBands(tasks: readonly TaskNode[], windowMs: number, nowMs: number, scopeTaskIds?: ReadonlySet<string> | null): ExecutionBands {
  const stalled: ExecutionRow[] = []
  const executing: ExecutionRow[] = []
  let claims = 0
  for (const task of executableLeaves(tasks)) {
    if (scopeTaskIds && !scopeTaskIds.has(task.id)) continue
    const state = observedExecutionState(task, windowMs, nowMs)
    if (!state) continue
    claims += 1
    if (state === 'stalled') stalled.push(executionRow(task))
    else if (state === 'executing') executing.push(executionRow(task))
  }
  const oldestFirst = (left: ExecutionRow, right: ExecutionRow) =>
    (sinceMs(left) || 0) - (sinceMs(right) || 0) || left.taskId.localeCompare(right.taskId)
  stalled.sort(oldestFirst)
  executing.sort((left, right) => oldestFirst(right, left))
  return { stalled: boundBand(stalled), executing: boundBand(executing), claims }
}

export function projectReleaseKpis(tasks: readonly TaskNode[], windowMs: number, nowMs: number, scopeTaskIds?: ReadonlySet<string> | null) {
  return projectTaskSnapshot(tasks, windowMs, nowMs, scopeTaskIds)
}

/** URL of the Tasks list holding exactly the stalled or executing claims the band counted. */
export function executionDrilldownParams(
  execution: 'stalled' | 'executing',
  workspaceId: string,
  release: string
): URLSearchParams {
  const params = new URLSearchParams({ workspaceId })
  // Always explicit, `all` included: without it the Tasks list falls back to the active release.
  params.set('release', release)
  params.set('taskStatus', ACTIVE_CLAIM_STATUSES.join(','))
  params.set('taskExcludeTags', 'all')
  params.set('taskExecution', execution)
  return params
}

/** Statuses the Tasks list must show for a progress KPI; `total` is every non-cancelled status. */
export function flowStageStatuses(stage: FlowStage | 'total'): string[] {
  return stage === 'total' ? Object.values(FLOW_STAGES).flat() : [...FLOW_STAGES[stage]]
}

/** URL of the Tasks list holding exactly the executable leaves a progress KPI counted. */
export function flowDrilldownParams(stage: FlowStage | 'total', workspaceId: string, release: string): URLSearchParams {
  const params = new URLSearchParams({ workspaceId })
  // Always explicit, `all` included: without it the Tasks list falls back to the active release.
  params.set('release', release)
  params.set('taskStatus', flowStageStatuses(stage).join(','))
  params.set('taskExcludeTags', 'all')
  params.set('taskRows', 'leaves')
  return params
}

/**
 * Which workspaces All mode aggregates: every workspace, or those with meaningful task activity in
 * the last N hours or days. It selects workspaces only; their counts stay current-state totals.
 */
export type ActivityWindow = { amount: number; unit: 'h' | 'd' } | null
export const ACTIVITY_WINDOW_PARAM = 'activeWithin'
export const DEFAULT_ACTIVITY_WINDOW: ActivityWindow = { amount: 7, unit: 'd' }

export function parseActivityWindow(value: string | null): ActivityWindow {
  if (value === 'all') return null
  const match = value ? /^([1-9]\d{0,3})([hd])$/.exec(value) : null
  return match ? { amount: Number(match[1]), unit: match[2] as 'h' | 'd' } : DEFAULT_ACTIVITY_WINDOW
}

export function serializeActivityWindow(window: ActivityWindow): string {
  return window ? `${window.amount}${window.unit}` : 'all'
}

export function activityWindowLabel(window: ActivityWindow): string {
  if (!window) return 'all workspaces'
  const unit = window.unit === 'h' ? 'hour' : 'day'
  return `active in the last ${window.amount} ${unit}${window.amount === 1 ? '' : 's'}`
}

export type WorkspaceFlowRow = { workspaceId: string; title: string; flow: FlowKpis; activeReleases: { id: string; name: string }[] }

export type AllWorkspaceFlow = {
  rows: WorkspaceFlowRow[]
  totals: FlowKpis
  /** Workspaces in the namespace, and those whose server summary carried no progress figures. */
  workspaceCount: number
  unavailable: string[]
  /** Workspaces the window leaves out that still hold an operator obligation. */
  excludedWithObligations: { workspaceId: string; title: string; count: number }[]
}

export function projectAllWorkspaceFlow(
  summaries: readonly WorkspaceSummary[],
  window: ActivityWindow,
  nowMs: number,
  operatorObligationsByWorkspace: ReadonlyMap<string, number>
): AllWorkspaceFlow {
  const sinceMs = window ? nowMs - window.amount * (window.unit === 'h' ? 3_600_000 : 86_400_000) : -Infinity
  const rows: WorkspaceFlowRow[] = []
  const unavailable: string[] = []
  const excludedWithObligations: AllWorkspaceFlow['excludedWithObligations'] = []
  for (const summary of summaries) {
    const { id, title } = summary.workspace
    if (!summary.flow) { unavailable.push(title || id); continue }
    const activeMs = summary.flow.lastMeaningfulActivityAt ? Date.parse(summary.flow.lastMeaningfulActivityAt) : NaN
    if (window && !(activeMs >= sinceMs)) {
      const count = operatorObligationsByWorkspace.get(id) ?? 0
      if (count > 0) excludedWithObligations.push({ workspaceId: id, title: title || id, count })
      continue
    }
    rows.push({ workspaceId: id, title: title || id, flow: summary.flow, activeReleases: summary.activeReleases ?? [] })
  }
  rows.sort((left, right) => (Date.parse(right.flow.lastMeaningfulActivityAt ?? '') || 0) - (Date.parse(left.flow.lastMeaningfulActivityAt ?? '') || 0) ||
    left.title.localeCompare(right.title))
  const sum = (key: FlowStage | 'leafTotal' | 'cancelled') => rows.reduce((total, row) => total + row.flow[key], 0)
  const stages = Object.fromEntries((Object.keys(FLOW_STAGES) as FlowStage[]).map((stage) => [stage, sum(stage)])) as Record<FlowStage, number>
  const leafTotal = sum('leafTotal')
  const latest = Math.max(...rows.map((row) => Date.parse(row.flow.lastMeaningfulActivityAt ?? '')).filter(Number.isFinite), -Infinity)
  return {
    rows,
    totals: {
      leafTotal,
      ...stages,
      cancelled: sum('cancelled'),
      donePercent: leafTotal ? Math.floor((100 * stages.done) / leafTotal) : undefined,
      lastMeaningfulActivityAt: Number.isFinite(latest) ? new Date(latest).toISOString() : undefined
    },
    workspaceCount: summaries.length,
    unavailable,
    excludedWithObligations
  }
}
