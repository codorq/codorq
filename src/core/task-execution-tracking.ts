import { isAgentActiveWorkStatus, type TaskStatus } from '../tasks/status.js'
import { readStringValue } from './metadata-utils.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { TaskRecord } from './task-record-types.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'
import type {
  WorkspaceMyWorkStaleInProgressItem,
  WorkspaceMyWorkTaskExecutionItem
} from './workspace-view-types.js'

export function parseTokenUsage(value: unknown): { input?: number; output?: number; total?: number } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const usage = value as Record<string, unknown>
  const input = toUsageNumber(usage.input ?? usage.prompt ?? usage.promptTokens ?? usage.inputTokens)
  const output = toUsageNumber(usage.output ?? usage.completion ?? usage.completionTokens ?? usage.outputTokens)
  const total = toUsageNumber(usage.total ?? usage.totalTokens)
  if (input === undefined && output === undefined && total === undefined) return undefined
  return { input, output, total }
}

function toUsageNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value)
  if (typeof value === 'string') {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed)
  }
  return undefined
}

/** Return the durable entry time for the task's current status, when provenance is valid. */
export function readTaskStageEntryAt(metadata: Record<string, unknown> | null | undefined, status: TaskStatus): string | undefined {
  const execution = metadata?.execution
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return undefined
  const transition = (execution as Record<string, unknown>).lastTransition
  if (!transition || typeof transition !== 'object' || Array.isArray(transition)) return undefined
  const row = transition as Record<string, unknown>
  const at = readStringValue(row.at)
  if (readStringValue(row.to) !== status || !at || !Number.isFinite(Date.parse(at))) return undefined
  return at
}

const DEFAULT_IN_PROGRESS_EVIDENCE_WINDOW_MS = 90_000
const MIN_STALLED_EVIDENCE_GAP_MS = 10 * 60_000

export interface TaskActivityContext {
  assignedAgent?: AgentInstanceRecord
  terminalBinding?: TerminalBindingRecord
  // Existing read-only observation: true = work visible, false = no visible work,
  // undefined = not observed. A heartbeat or missing binding is not a work observation.
  hasVisibleAgentWork?: boolean
}

export type TaskExecutionEvidenceSource =
  | 'task_update'
  | 'task_dependency'
  | 'channel_post'
  | 'review_finding'
  | 'qa_result'
  | 'task_activity_ping'

export type TaskActivityClassification =
  | 'active_working'
  | 'silent_in_progress'
  | 'alive_no_task_evidence'
  | 'stalled'

export type TaskActivityHeartbeatResult =
  | {
      ok: true
      taskId: string
      actorAgentId: string
      classification: TaskActivityClassification
      lastActivityAt: string
      lastActivitySource: 'task_activity_ping'
      lastActivityPhase?: string
      recommendedAction?: string
    }
  | {
      ok: false
      reason: 'task_not_found' | 'task_not_in_progress' | 'workspace_mismatch' | 'actor_mismatch'
      status?: TaskStatus
      taskWorkspaceId?: string
      assignedAgentId?: string
    }

export function withTaskExecutionProvenance(
  metadata: Record<string, unknown> | undefined,
  input: {
    actorAgentId?: string
    actorFamily?: string
    actorModel?: string
    statusFrom: TaskStatus
    statusTo: TaskStatus
    tokenUsage?: { input?: number; output?: number; total?: number }
  },
  timestamp: string
): Record<string, unknown> | undefined {
  const shouldCaptureStatus =
    input.statusFrom !== input.statusTo &&
    ['in_progress', 'ready_for_review', 'review_in_progress', 'ready_for_qa', 'qa_in_progress', 'done', 'qa_failed', 'changes_required'].includes(input.statusTo)
  const hasUsage = Boolean(input.tokenUsage)
  if (!shouldCaptureStatus && !hasUsage) return metadata

  const next = { ...(metadata || {}) }
  const execution = (next.execution && typeof next.execution === 'object' && !Array.isArray(next.execution))
    ? { ...(next.execution as Record<string, unknown>) }
    : {}

  if (shouldCaptureStatus) {
    execution.lastTransition = {
      at: timestamp,
      from: input.statusFrom,
      to: input.statusTo,
      actorAgentId: input.actorAgentId,
      actorFamily: input.actorFamily,
      model: input.actorModel
    }
    if (input.actorModel) {
      next.lastExecutionModel = input.actorModel
    }
    if (input.statusTo === 'in_progress') {
      execution.inProgressSince = timestamp
      delete execution.firstWorkEvidenceAt
      delete execution.firstWorkEvidenceSource
      delete execution.staleInProgressAlertAt
      delete execution.staleInProgressAlertSource
      delete execution.staleInProgressAlertWindowMs
      delete execution.staleInProgressAlertSince
      delete execution.staleInProgressAlertDelivery
    }
  }

  if (hasUsage) {
    execution.lastTokenUsage = {
      ...(input.tokenUsage || {}),
      at: timestamp,
      actorAgentId: input.actorAgentId,
      model: input.actorModel
    }
  }

  next.execution = execution
  return next
}

export function withTaskExecutionEvidence(
  metadata: Record<string, unknown> | undefined,
  source: TaskExecutionEvidenceSource,
  timestamp: string
): Record<string, unknown> {
  const next = { ...(metadata || {}) }
  // Task-linked work evidence also invalidates bookkeeping in the same clock tick.
  delete next.schedulerActivity
  const execution = (next.execution && typeof next.execution === 'object' && !Array.isArray(next.execution))
    ? { ...(next.execution as Record<string, unknown>) }
    : {}

  const current = readStringValue(execution.firstWorkEvidenceAt)
  if (!current) {
    execution.firstWorkEvidenceAt = timestamp
    execution.firstWorkEvidenceSource = source
  }

  next.execution = execution
  return next
}

export function withTaskActivityHeartbeat(
  metadata: Record<string, unknown> | undefined,
  input: {
    actorAgentId: string
    phase?: string
    note?: string
    terminalSessionId?: string
  },
  timestamp: string
): Record<string, unknown> {
  const next = withTaskExecutionEvidence(metadata, 'task_activity_ping', timestamp)
  const execution = (next.execution && typeof next.execution === 'object' && !Array.isArray(next.execution))
    ? { ...(next.execution as Record<string, unknown>) }
    : {}

  execution.lastActivityAt = timestamp
  execution.lastActivitySource = 'task_activity_ping'
  execution.lastActivityActorAgentId = input.actorAgentId
  const phase = normalizeWatchdogText(input.phase)
  const note = normalizeWatchdogText(input.note)
  const terminalSessionId = normalizeWatchdogText(input.terminalSessionId)
  if (phase) execution.lastActivityPhase = phase
  else delete execution.lastActivityPhase
  if (note) execution.lastActivityNote = note
  else delete execution.lastActivityNote
  if (terminalSessionId) execution.lastActivityTerminalSessionId = terminalSessionId
  else delete execution.lastActivityTerminalSessionId
  delete execution.watchdogAlertAt
  delete execution.watchdogAlertSince
  delete execution.watchdogAlertClassification
  delete execution.watchdogRecommendation
  next.execution = execution
  return next
}

export function readInProgressEvidenceWindowMs(workspaceMetadata: Record<string, unknown> | undefined): number {
  const execution = workspaceMetadata?.execution
  const candidates = [
    typeof execution === 'object' && execution && !Array.isArray(execution)
      ? (execution as Record<string, unknown>).inProgressEvidenceWindowMs
      : undefined,
    typeof execution === 'object' && execution && !Array.isArray(execution)
      ? (execution as Record<string, unknown>).inProgressEvidenceWindowSeconds
      : undefined,
    workspaceMetadata?.inProgressEvidenceWindowMs,
    workspaceMetadata?.inProgressEvidenceWindowSeconds
  ]

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate >= 1000 ? Math.floor(candidate) : Math.floor(candidate * 1000)
    }
    if (typeof candidate === 'string') {
      const parsed = Number(candidate)
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed >= 1000 ? Math.floor(parsed) : Math.floor(parsed * 1000)
      }
    }
  }

  return DEFAULT_IN_PROGRESS_EVIDENCE_WINDOW_MS
}

export function readStaleInProgressState(
  task: TaskRecord,
  windowMs: number,
  nowMs: number,
  context: TaskActivityContext = {}
): WorkspaceMyWorkStaleInProgressItem | null {
  if (task.status !== 'in_progress') return null
  const execution = task.metadata?.execution
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return null

  const executionRecord = execution as Record<string, unknown>
  const inProgressSince = readStringValue(executionRecord.inProgressSince)
  if (!inProgressSince) return null
  const startedAtMs = Date.parse(inProgressSince)
  if (!Number.isFinite(startedAtMs)) return null

  const firstWorkEvidenceAt = readStringValue(executionRecord.firstWorkEvidenceAt)
  const lastActivityAt = readStringValue(executionRecord.lastActivityAt)
  const usefulActivityAt = latestIsoTimestamp([lastActivityAt, firstWorkEvidenceAt])
  const usefulActivityMs = usefulActivityAt ? Date.parse(usefulActivityAt) : NaN
  const hasUsefulActivity = Number.isFinite(usefulActivityMs) && usefulActivityMs >= startedAtMs
  if (hasUsefulActivity && nowMs - usefulActivityMs < windowMs) return null
  // Durable MCP evidence is stale/absent, but the pane itself is visibly mid-turn
  // right now: no watchdog alert, no wake injection. This is deliberately a full
  // suppression, not a softer classification, because any non-null return here
  // still triggers alertStaleInProgressAsync at the workspace-briefs call site.
  if (context.hasVisibleAgentWork) return null

  const ageMs = hasUsefulActivity ? nowMs - usefulActivityMs : nowMs - startedAtMs
  if (!Number.isFinite(ageMs) || ageMs < windowMs) return null

  const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
  const alertAt = readStringValue(executionRecord.staleInProgressAlertAt)
  const classification = classifyTaskWatchdogState({
    hasFreshEvidence: false,
    hasUsefulActivity,
    evidenceOverdue: true,
    inactivityMs: ageMs,
    windowMs,
    context
  })
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    updatedAt: task.updatedAt,
    assignedAgentId,
    inProgressSince,
    ageSeconds: Math.max(0, Math.floor(ageMs / 1000)),
    evidenceWindowSeconds: Math.max(1, Math.floor(windowMs / 1000)),
    alertAt,
    classification,
    lastActivityAt: usefulActivityAt,
    lastActivitySource: readStringValue(executionRecord.lastActivitySource) || readStringValue(executionRecord.firstWorkEvidenceSource),
    lastActivityPhase: readStringValue(executionRecord.lastActivityPhase),
    terminalBindingStatus: context.terminalBinding?.status,
    recommendedAction: buildWatchdogRecommendation(context.assignedAgent, classification),
    recoveryDisabled: true
  }
}

/**
 * The active status of an execution run that is still open underneath a top-level status that
 * says otherwise. A blocking finding demotes a task to changes_required under an agent that is
 * still executing it, so the top-level status lies; `lastTransition.to` naming an active status,
 * with the run's `inProgressSince` stamp, means no transition has closed that run yet (task
 * 49252d4d AC2). That sweep is the only writer that leaves a run open underneath a non-active
 * status: task_update closes a run into blocked, ready or draft without restamping
 * `lastTransition`, and finding restoration and assignment recovery return work to a queue the
 * same way, so any other non-active status means the run is over (task 28a5152e). The demoted run
 * also occupies only the agent that executes it, not a replacement fix agent the sweep assigned.
 * Undefined when there is no such open run.
 */
export function readOpenExecutionRunStatus(
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus
): TaskStatus | undefined {
  if (status !== 'changes_required' && !isAgentActiveWorkStatus(status)) return undefined
  const execution = metadata?.execution
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return undefined
  const lastTransition = (execution as Record<string, unknown>).lastTransition
  if (!lastTransition || typeof lastTransition !== 'object' || Array.isArray(lastTransition)) return undefined
  const to = readStringValue((lastTransition as Record<string, unknown>).to) as TaskStatus | undefined
  if (!to || !isAgentActiveWorkStatus(to)) return undefined
  if (status === 'changes_required') {
    const runActor = readStringValue((lastTransition as Record<string, unknown>).actorAgentId)
    const assignee = readStringValue(metadata?.assignedAgentId)
    if (runActor && assignee && runActor !== assignee) return undefined
  }
  return readStringValue((execution as Record<string, unknown>).inProgressSince) ? to : undefined
}

export function readInProgressExecutionSummary(
  task: Pick<TaskRecord, 'status' | 'metadata'>,
  windowMs: number,
  nowMs: number,
  context: TaskActivityContext = {}
): WorkspaceMyWorkTaskExecutionItem | undefined {
  if (task.status !== 'in_progress') return undefined
  const execution = task.metadata?.execution
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return undefined

  const executionRecord = execution as Record<string, unknown>
  const inProgressSince = readStringValue(executionRecord.inProgressSince)
  if (!inProgressSince) return undefined
  const startedAtMs = Date.parse(inProgressSince)
  if (!Number.isFinite(startedAtMs)) return undefined

  const firstWorkEvidenceAt = readStringValue(executionRecord.firstWorkEvidenceAt)
  const firstWorkEvidenceSource = readStringValue(executionRecord.firstWorkEvidenceSource)
  const lastActivityAt = readStringValue(executionRecord.lastActivityAt)
  const lastActivitySource = readStringValue(executionRecord.lastActivitySource)
  const lastActivityPhase = readStringValue(executionRecord.lastActivityPhase)
  const lastActivityNote = readStringValue(executionRecord.lastActivityNote)
  const usefulActivityAt = latestIsoTimestamp([lastActivityAt, firstWorkEvidenceAt])
  const usefulActivityMs = usefulActivityAt ? Date.parse(usefulActivityAt) : NaN
  const hasUsefulActivity = Number.isFinite(usefulActivityMs) && usefulActivityMs >= startedAtMs
  const hasFreshEvidence = hasUsefulActivity && nowMs - usefulActivityMs < windowMs
  const ageMs = nowMs - startedAtMs
  const ageSeconds = Number.isFinite(ageMs) ? Math.max(0, Math.floor(ageMs / 1000)) : undefined
  const inactivityMs = hasUsefulActivity ? nowMs - usefulActivityMs : ageMs
  const evidenceOverdue = Number.isFinite(inactivityMs) && inactivityMs >= windowMs
  const staleInProgress = !hasFreshEvidence && evidenceOverdue && context.hasVisibleAgentWork !== true
  const classification = classifyTaskWatchdogState({
    hasFreshEvidence,
    hasUsefulActivity,
    evidenceOverdue,
    inactivityMs,
    windowMs,
    context
  })

  return {
    inProgressSince,
    firstWorkEvidenceAt,
    firstWorkEvidenceSource,
    lastActivityAt,
    lastActivitySource,
    lastActivityPhase,
    lastActivityNote,
    evidenceWindowSeconds: Math.max(1, Math.floor(windowMs / 1000)),
    ageSeconds,
    needsFirstEvidence: !hasUsefulActivity,
    staleInProgress,
    staleInProgressAlertAt: readStringValue(executionRecord.staleInProgressAlertAt),
    classification,
    recommendedAction: classification === 'active_working' || staleInProgress
      ? buildWatchdogRecommendation(context.assignedAgent, classification)
      : 'Await task-linked evidence; current progress is unknown.'
  }
}

function latestIsoTimestamp(values: Array<string | undefined>): string | undefined {
  let latest: { value: string; ms: number } | undefined
  for (const value of values) {
    if (!value) continue
    const ms = Date.parse(value)
    if (!Number.isFinite(ms)) continue
    if (!latest || ms > latest.ms) latest = { value, ms }
  }
  return latest?.value
}

function classifyTaskWatchdogState(input: {
  hasFreshEvidence: boolean
  hasUsefulActivity: boolean
  evidenceOverdue: boolean
  inactivityMs: number
  windowMs: number
  context: TaskActivityContext
}): TaskActivityClassification {
  if (input.hasFreshEvidence || input.context.hasVisibleAgentWork === true) return 'active_working'
  if (!input.evidenceOverdue) return 'silent_in_progress'
  if (input.context.terminalBinding?.status === 'live') {
    return input.hasUsefulActivity ? 'silent_in_progress' : 'alive_no_task_evidence'
  }
  const agentStatus = input.context.assignedAgent?.status
  const observedInactive = input.context.hasVisibleAgentWork === false ||
    agentStatus === 'expired' || agentStatus === 'transport_dead'
  if (observedInactive && input.inactivityMs >= Math.max(input.windowMs, MIN_STALLED_EVIDENCE_GAP_MS)) return 'stalled'
  return 'silent_in_progress'
}

function buildWatchdogRecommendation(
  agent: AgentInstanceRecord | undefined,
  classification: TaskActivityClassification
): string {
  if (classification === 'active_working') {
    return 'Current work is observed; no recovery needed. Task completion is not established.'
  }
  if (classification === 'silent_in_progress' || classification === 'alive_no_task_evidence') {
    return 'Task-linked progress is unknown; inspect the current work and request a task_activity_ping before declaring it stalled. Passive liveness is not progress. Automatic recovery is disabled.'
  }
  if (agent?.family === 'antigravity') {
    return 'Antigravity warning-only recovery: inspect the terminal; if it is stuck thinking, manually press Esc or Ctrl-C, then run /compress. Automatic recovery is disabled.'
  }
  if (agent?.family === 'claude') {
    return 'Claude warning-only recovery: inspect the terminal and consider /compact if context pressure is visible. Automatic recovery is disabled.'
  }
  if (agent?.family === 'codex') {
    return 'Codex warning-only recovery: inspect the terminal and request a fresh task_activity_ping or manual compact only if configured. Automatic recovery is disabled.'
  }
  return 'Inspect the assigned terminal session and request a fresh task_activity_ping. Automatic recovery is disabled.'
}

export function normalizeWatchdogText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return undefined
  return normalized.length > 240 ? normalized.slice(0, 240) : normalized
}
