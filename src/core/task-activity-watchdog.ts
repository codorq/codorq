import { normalizeAllowedAgent } from '../agents.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { TaskStatus } from '../tasks/status.js'
import {
  evaluateSessionWatchdog,
  type SessionWatchdogResult
} from '../terminal/session-watchdog.js'
import type { AgentInstanceRecord } from './agents-service.js'
import { readStringValue, isStaleTimestamp } from './metadata-utils.js'
import { buildTerminalBindingWakeTarget } from './scheduler-wake.js'
import type { TaskGraph, TaskRecord } from './task-record-types.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'
import type { WorkspaceMyWorkStaleInProgressItem } from './workspace-view-types.js'
import {
  normalizeWatchdogText,
  withTaskActivityHeartbeat,
  withTaskExecutionEvidence,
  type TaskActivityHeartbeatResult,
  type TaskExecutionEvidenceSource
} from './task-execution-tracking.js'
import { isActiveTaskStatus } from './task-stage-routing.js'
import { withNamespace } from './task-metadata-merge.js'
import type { WorkspaceRecord } from './workspaces.js'
import { getPostgresTaskVersion } from './tasks-service.js'
import { TaskUpdateConflictError } from './task-update-conflict.js'

type SessionRecord = {
  id: string
  agent: string
  updatedAt: string
  projectPath?: string
  title?: string
}

export interface TaskActivityWatchdogDeps {
  namespace: string
  channelSocketPath?: string
  getAdapter(): StorageAdapter
  getSqliteDb(): any
  getTaskById(taskId: string): TaskRecord | null
  getTaskByIdAsync(taskId: string): Promise<TaskRecord | null>
  getAgentInstanceById(agentId: string): AgentInstanceRecord | null
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  getSessionById(sessionId: string): SessionRecord | null
  getSessionByIdAsync(sessionId: string): Promise<SessionRecord | null>
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  listRegisteredAgentsAsync(workspaceId: string): Promise<AgentInstanceRecord[]>
  listTerminalBindings(workspaceId: string): Promise<TerminalBindingRecord[]>
  getTaskGraphAsync(listId: string): Promise<TaskGraph>
  updateAgentInstanceAsync(input: unknown): Promise<AgentInstanceRecord>
  upsertSessionAsync(input: unknown): Promise<void>
  addMessageAsync(input: unknown): Promise<void>
  postChannelMessage(input: {
    topic: string
    message: string
    sender?: string
    metadata?: Record<string, unknown>
    workspaceId?: string
  }): Promise<void>
  invalidateCaches(workspaceId: string): void
  sendResumeWakeAsync(input: {
    workspaceId: string
    agent: AgentInstanceRecord
    binding?: TerminalBindingRecord
    target?: string
    taskId: string
    title: string
    reason: string
  }): Promise<{ ok: boolean; reason?: string }>
}

export type TaskActivityHeartbeatInput = {
  workspaceId: string
  taskId: string
  actorAgentId: string
  phase?: string
  note?: string
  terminalSessionId?: string
}

export type SessionWatchdogOptions = {
  nowMs?: number
  stallMs?: number
  alertCooldownMs?: number
  emitChannelAlert?: boolean
}

export function recordTaskExecutionEvidence(
  deps: TaskActivityWatchdogDeps,
  taskId: string,
  source: TaskExecutionEvidenceSource,
  occurredAt = new Date().toISOString()
): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    const task = deps.getTaskById(taskId)
    if (!task || task.status !== 'in_progress') return
    const nextMetadata = withNamespace(withTaskExecutionEvidence(task.metadata, source, occurredAt), deps.namespace)
    const written = deps.getSqliteDb().prepare(`
      UPDATE tasks SET metadata_json = ?, updated_at = ?
      WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = ?
    `).run(nextMetadata ? JSON.stringify(nextMetadata) : null, occurredAt, taskId, task.status, task.updatedAt, JSON.stringify(task.metadata || {}))
    if (written.changes !== 1) continue
    const workspaceId = readStringValue(task.metadata?.workspaceId)
    if (workspaceId) deps.invalidateCaches(workspaceId)
    return
  }
  throw new TaskUpdateConflictError(taskId)
}

export async function recordTaskExecutionEvidenceAsync(
  deps: TaskActivityWatchdogDeps,
  taskId: string,
  source: TaskExecutionEvidenceSource,
  occurredAt = new Date().toISOString()
): Promise<void> {
  if (deps.getAdapter().engine === 'sqlite') {
    recordTaskExecutionEvidence(deps, taskId, source, occurredAt)
    return
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const task = await deps.getTaskByIdAsync(taskId)
    if (!task || task.status !== 'in_progress') return
    const nextMetadata = withNamespace(withTaskExecutionEvidence(task.metadata, source, occurredAt), deps.namespace)
    const written = await deps.getAdapter().requirePostgres().query(`
      UPDATE tasks SET metadata_json = $1, updated_at = $2 WHERE id = $3 AND xmin = $4::xid
    `, [nextMetadata ? JSON.stringify(nextMetadata) : null, occurredAt, taskId, getPostgresTaskVersion(task)])
    if (written.rowCount !== 1) continue
    const workspaceId = readStringValue(task.metadata?.workspaceId)
    if (workspaceId) deps.invalidateCaches(workspaceId)
    return
  }
  throw new TaskUpdateConflictError(taskId)
}

function recordTaskActivityHeartbeatOnce(
  deps: TaskActivityWatchdogDeps,
  input: TaskActivityHeartbeatInput
): TaskActivityHeartbeatResult {
  const task = deps.getTaskById(input.taskId)
  if (!task) return { ok: false, reason: 'task_not_found' }
  const observedMetadata = JSON.stringify(task.metadata || {})
  const taskWorkspaceId = readStringValue(task.metadata?.workspaceId)
  if (taskWorkspaceId && taskWorkspaceId !== input.workspaceId) {
    return { ok: false, reason: 'workspace_mismatch', taskWorkspaceId }
  }
  if (!isActiveTaskStatus(task.status)) {
    return { ok: false, reason: 'task_not_in_progress', status: task.status }
  }
  let assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
  if (assignedAgentId && assignedAgentId !== input.actorAgentId) {
    const assignedAgent = deps.getAgentInstanceById(assignedAgentId)
    let isAssignedAgentAlive = false
    if (assignedAgent && assignedAgent.status === 'active') {
      const session = assignedAgent.sessionId ? deps.getSessionById(assignedAgent.sessionId) : null
      isAssignedAgentAlive = !!(session && !isStaleTimestamp(session.updatedAt))
    }
    if (isAssignedAgentAlive) {
      return { ok: false, reason: 'actor_mismatch', assignedAgentId }
    }

    // Auto-remediate stale assignment
    const nextMetadata = { ...(task.metadata || {}) }
    nextMetadata.assignedAgentId = input.actorAgentId
    const routing = nextMetadata.routing && typeof nextMetadata.routing === 'object' && !Array.isArray(nextMetadata.routing)
      ? { ...(nextMetadata.routing as Record<string, unknown>) }
      : {}
    routing.assignedAgentId = input.actorAgentId
    routing.implementationAssignedAgentId = input.actorAgentId
    nextMetadata.lastImplementerAgentId = input.actorAgentId
    nextMetadata.routing = routing
    task.metadata = nextMetadata
    assignedAgentId = input.actorAgentId
  }

  const timestamp = new Date().toISOString()
  const nextMetadata = withNamespace(
    withTaskActivityHeartbeat(task.metadata, {
      actorAgentId: input.actorAgentId,
      phase: input.phase,
      note: input.note,
      terminalSessionId: input.terminalSessionId
    }, timestamp),
    deps.namespace
  )
  const written = deps.getSqliteDb()
    .prepare(
      `
      UPDATE tasks
      SET metadata_json = ?, updated_at = ?
      WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = ?
      `
    )
    .run(nextMetadata ? JSON.stringify(nextMetadata) : null, timestamp, task.id, task.status, task.updatedAt, observedMetadata)
  if (written.changes !== 1) throw new TaskUpdateConflictError(task.id)
  deps.invalidateCaches(input.workspaceId)

  return {
    ok: true,
    taskId: task.id,
    actorAgentId: input.actorAgentId,
    classification: 'active_working',
    lastActivityAt: timestamp,
    lastActivitySource: 'task_activity_ping',
    lastActivityPhase: normalizeWatchdogText(input.phase),
    recommendedAction: 'No recovery needed; recent task-linked activity is present.'
  }
}

async function recordTaskActivityHeartbeatOnceAsync(
  deps: TaskActivityWatchdogDeps,
  input: TaskActivityHeartbeatInput
): Promise<TaskActivityHeartbeatResult> {
  if (deps.getAdapter().engine === 'sqlite') {
    return recordTaskActivityHeartbeatOnce(deps, input)
  }
  const task = await deps.getTaskByIdAsync(input.taskId)
  if (!task) return { ok: false, reason: 'task_not_found' }
  const taskWorkspaceId = readStringValue(task.metadata?.workspaceId)
  if (taskWorkspaceId && taskWorkspaceId !== input.workspaceId) {
    return { ok: false, reason: 'workspace_mismatch', taskWorkspaceId }
  }
  if (!isActiveTaskStatus(task.status)) {
    return { ok: false, reason: 'task_not_in_progress', status: task.status }
  }
  let assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
  if (assignedAgentId && assignedAgentId !== input.actorAgentId) {
    const assignedAgent = await deps.getAgentInstanceByIdAsync(assignedAgentId)
    let isAssignedAgentAlive = false
    if (assignedAgent && assignedAgent.status === 'active') {
      const session = assignedAgent.sessionId ? await deps.getSessionByIdAsync(assignedAgent.sessionId) : null
      isAssignedAgentAlive = !!(session && !isStaleTimestamp(session.updatedAt))
    }
    if (isAssignedAgentAlive) {
      return { ok: false, reason: 'actor_mismatch', assignedAgentId }
    }

    // Auto-remediate stale assignment
    const nextMetadata = { ...(task.metadata || {}) }
    nextMetadata.assignedAgentId = input.actorAgentId
    const routing = nextMetadata.routing && typeof nextMetadata.routing === 'object' && !Array.isArray(nextMetadata.routing)
      ? { ...(nextMetadata.routing as Record<string, unknown>) }
      : {}
    routing.assignedAgentId = input.actorAgentId
    routing.implementationAssignedAgentId = input.actorAgentId
    nextMetadata.lastImplementerAgentId = input.actorAgentId
    nextMetadata.routing = routing
    task.metadata = nextMetadata
    assignedAgentId = input.actorAgentId
  }

  const timestamp = new Date().toISOString()
  const nextMetadata = withNamespace(
    withTaskActivityHeartbeat(task.metadata, {
      actorAgentId: input.actorAgentId,
      phase: input.phase,
      note: input.note,
      terminalSessionId: input.terminalSessionId
    }, timestamp),
    deps.namespace
  )
  const written = await deps.getAdapter().requirePostgres().query(
    `
    UPDATE tasks
    SET metadata_json = $1, updated_at = $2
    WHERE id = $3 AND xmin = $4::xid
    `,
    [nextMetadata ? JSON.stringify(nextMetadata) : null, timestamp, task.id, getPostgresTaskVersion(task)]
  )
  if (written.rowCount !== 1) throw new TaskUpdateConflictError(task.id)
  deps.invalidateCaches(input.workspaceId)

  return {
    ok: true,
    taskId: task.id,
    actorAgentId: input.actorAgentId,
    classification: 'active_working',
    lastActivityAt: timestamp,
    lastActivitySource: 'task_activity_ping',
    lastActivityPhase: normalizeWatchdogText(input.phase),
    recommendedAction: 'No recovery needed; recent task-linked activity is present.'
  }
}

// Re-read and recheck ownership on each retry; never retry a non-conflict error.
export function recordTaskActivityHeartbeat(deps: TaskActivityWatchdogDeps, input: TaskActivityHeartbeatInput): TaskActivityHeartbeatResult {
  for (let attempt = 0; ; attempt++) {
    try { return recordTaskActivityHeartbeatOnce(deps, input) } catch (error) {
      if (!(error instanceof TaskUpdateConflictError) || attempt >= 1) throw error
    }
  }
}

export async function recordTaskActivityHeartbeatAsync(deps: TaskActivityWatchdogDeps, input: TaskActivityHeartbeatInput): Promise<TaskActivityHeartbeatResult> {
  for (let attempt = 0; ; attempt++) {
    try { return await recordTaskActivityHeartbeatOnceAsync(deps, input) } catch (error) {
      if (!(error instanceof TaskUpdateConflictError) || attempt >= 1) throw error
    }
  }
}

export function markStaleInProgressAlerted(
  deps: TaskActivityWatchdogDeps,
  task: TaskRecord,
  timestamp: string,
  windowMs: number,
  stale?: WorkspaceMyWorkStaleInProgressItem
): void {
  const nextMetadata = { ...(task.metadata || {}) }
  const execution = (nextMetadata.execution && typeof nextMetadata.execution === 'object' && !Array.isArray(nextMetadata.execution))
    ? { ...(nextMetadata.execution as Record<string, unknown>) }
    : {}
  execution.staleInProgressAlertAt = timestamp
  execution.staleInProgressAlertSource = 'workspace_my_work'
  execution.staleInProgressAlertWindowMs = windowMs
  execution.staleInProgressAlertSince = readStringValue(execution.inProgressSince) || timestamp
  execution.watchdogAlertAt = timestamp
  execution.watchdogAlertSince = readStringValue(execution.inProgressSince) || timestamp
  if (stale?.classification) execution.watchdogAlertClassification = stale.classification
  if (stale?.recommendedAction) execution.watchdogRecommendation = stale.recommendedAction
  execution.watchdogRecoveryDisabled = true
  execution.staleInProgressAlertDelivery = { state: 'pending', at: timestamp }
  nextMetadata.execution = execution
  const namespaced = withNamespace(nextMetadata, deps.namespace)
  const written = deps.getSqliteDb()
    .prepare(
      `
      UPDATE tasks
      SET metadata_json = ?, updated_at = ?
      WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = ?
      `
    )
    .run(namespaced ? JSON.stringify(namespaced) : null, timestamp, task.id, task.status, task.updatedAt, JSON.stringify(task.metadata || {}))
  if (written.changes !== 1) throw new TaskUpdateConflictError(task.id)
  const workspaceId = readStringValue(task.metadata?.workspaceId)
  if (workspaceId) {
    deps.invalidateCaches(workspaceId)
  }
}

export async function markStaleInProgressAlertedAsync(
  deps: TaskActivityWatchdogDeps,
  task: TaskRecord,
  timestamp: string,
  windowMs: number,
  stale?: WorkspaceMyWorkStaleInProgressItem
): Promise<void> {
  if (deps.getAdapter().engine === 'sqlite') {
    markStaleInProgressAlerted(deps, task, timestamp, windowMs, stale)
    return
  }
  const nextMetadata = { ...(task.metadata || {}) }
  const execution = (nextMetadata.execution && typeof nextMetadata.execution === 'object' && !Array.isArray(nextMetadata.execution))
    ? { ...(nextMetadata.execution as Record<string, unknown>) }
    : {}
  execution.staleInProgressAlertAt = timestamp
  execution.staleInProgressAlertSource = 'workspace_my_work'
  execution.staleInProgressAlertWindowMs = windowMs
  execution.staleInProgressAlertSince = readStringValue(execution.inProgressSince) || timestamp
  execution.watchdogAlertAt = timestamp
  execution.watchdogAlertSince = readStringValue(execution.inProgressSince) || timestamp
  if (stale?.classification) execution.watchdogAlertClassification = stale.classification
  if (stale?.recommendedAction) execution.watchdogRecommendation = stale.recommendedAction
  execution.watchdogRecoveryDisabled = true
  execution.staleInProgressAlertDelivery = { state: 'pending', at: timestamp }
  nextMetadata.execution = execution
  const namespaced = withNamespace(nextMetadata, deps.namespace)
  const written = await deps.getAdapter().requirePostgres().query(
    `
    UPDATE tasks
    SET metadata_json = $1, updated_at = $2
    WHERE id = $3 AND status = $4 AND updated_at = $5 AND COALESCE(metadata_json, '{}') = $6
    `,
    [namespaced ? JSON.stringify(namespaced) : null, timestamp, task.id, task.status, task.updatedAt, JSON.stringify(task.metadata || {})]
  )
  if (written.rowCount !== 1) throw new TaskUpdateConflictError(task.id)
  const workspaceId = readStringValue(task.metadata?.workspaceId)
  if (workspaceId) {
    deps.invalidateCaches(workspaceId)
  }
}

async function markStaleAlertDeliveredAsync(deps: TaskActivityWatchdogDeps, taskId: string, attemptAt: string): Promise<void> {
  const task = await deps.getTaskByIdAsync(taskId)
  if (!task) throw new TaskUpdateConflictError(taskId)
  const execution = task.metadata?.execution
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)) throw new TaskUpdateConflictError(taskId)
  const delivery = (execution as Record<string, unknown>).staleInProgressAlertDelivery
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery) ||
    (delivery as Record<string, unknown>).state !== 'pending' || (delivery as Record<string, unknown>).at !== attemptAt) {
    throw new TaskUpdateConflictError(taskId)
  }
  const metadata = withNamespace({ ...task.metadata, execution: { ...(execution as Record<string, unknown>),
    staleInProgressAlertDelivery: { state: 'delivered', at: attemptAt } } }, deps.namespace)
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const written = deps.getSqliteDb().prepare(`UPDATE tasks SET metadata_json = ?
      WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = ?`)
      .run(JSON.stringify(metadata), task.id, task.status, task.updatedAt, JSON.stringify(task.metadata || {}))
    if (written.changes !== 1) throw new TaskUpdateConflictError(taskId)
  } else {
    const written = await adapter.requirePostgres().query(`UPDATE tasks SET metadata_json = $1 WHERE id = $2 AND xmin = $3::xid`,
      [JSON.stringify(metadata), task.id, getPostgresTaskVersion(task)])
    if (written.rowCount !== 1) throw new TaskUpdateConflictError(taskId)
  }
  const workspaceId = readStringValue(task.metadata?.workspaceId)
  if (workspaceId) deps.invalidateCaches(workspaceId)
}

export async function alertStaleInProgressAsync(
  deps: TaskActivityWatchdogDeps,
  input: {
    workspaceId: string
    task: TaskRecord
    windowMs: number
    stale: WorkspaceMyWorkStaleInProgressItem
  }
): Promise<void> {
  const leadAgentId = (await deps.getWorkspaceByIdAsync(input.workspaceId))?.leadAgentId
  const topic = `workspace/${input.workspaceId}/instructions`
  const assignedAgentId = readStringValue(input.task.metadata?.assignedAgentId)
  const recommendation = input.stale.recommendedAction || 'Check the assigned terminal session and ask the agent for a task-linked activity update.'
  const taskRef = `"${input.task.title}" (${input.task.id})`
  const message =
    `Session watchdog alert: task ${taskRef} has been in_progress for ${input.stale.ageSeconds}s ` +
    `without recent task-linked evidence after the ${input.stale.evidenceWindowSeconds}s freshness window. This alone does not prove a stall. ` +
    `Classification: ${input.stale.classification || 'silent_in_progress'}. Recommended manual action: ${recommendation}`
  const metadata = {
    type: 'instruction',
    kind: 'stale_in_progress',
    watchdog: true,
    taskId: input.task.id,
    taskTitle: input.task.title,
    assignedAgentId,
    inProgressSince: input.stale.inProgressSince,
    ageSeconds: input.stale.ageSeconds,
    evidenceWindowSeconds: input.stale.evidenceWindowSeconds,
    classification: input.stale.classification,
    lastActivityAt: input.stale.lastActivityAt,
    lastActivitySource: input.stale.lastActivitySource,
    lastActivityPhase: input.stale.lastActivityPhase,
    terminalBindingStatus: input.stale.terminalBindingStatus,
    recommendedAction: recommendation,
    recoveryDisabled: true,
    audience: [
      ...(leadAgentId ? [{ type: 'agent', agentId: leadAgentId as string }] : []),
      { type: 'role', role: 'lead' as const }
    ]
  }

  // Do not publish an alert computed from a snapshot that lost the write race.
  const alertAt = new Date().toISOString()
  await markStaleInProgressAlertedAsync(deps, input.task, alertAt, input.windowMs, input.stale)
  await deps.upsertSessionAsync({
    id: topic,
    title: topic,
    agent: 'system',
    metadata: { type: 'instructions', workspaceId: input.workspaceId }
  })
  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: message,
    metadata
  })
  if (deps.channelSocketPath) {
    await deps.postChannelMessage({
      workspaceId: input.workspaceId,
      topic,
      message,
      metadata
    })
  }
  await markStaleAlertDeliveredAsync(deps, input.task.id, alertAt)
}

export async function evaluateSessionWatchdogAlerts(
  deps: TaskActivityWatchdogDeps,
  workspaceId: string,
  options: SessionWatchdogOptions = {}
): Promise<SessionWatchdogResult[]> {
  const listId = `${deps.namespace}::workspace-${workspaceId}`
  const agents = await deps.listRegisteredAgentsAsync(workspaceId)
  const bindings = new Map((await deps.listTerminalBindings(workspaceId)).map((binding) => [binding.agentId, binding]))
  const graph = await deps.getTaskGraphAsync(listId)
  const activeTaskStatuses = new Set<TaskStatus>(['in_progress', 'review_in_progress', 'qa_in_progress'])
  const results: SessionWatchdogResult[] = []

  for (const agent of agents) {
    if (agent.status !== 'active' && agent.status !== 'idle' && agent.status !== 'transport_dead') continue
    const task = graph.tasks.find((entry) =>
      activeTaskStatuses.has(entry.status) && readStringValue(entry.metadata?.assignedAgentId) === agent.id
    )
    const execution = task?.metadata?.execution && typeof task.metadata.execution === 'object' && !Array.isArray(task.metadata.execution)
      ? task.metadata.execution as Record<string, unknown>
      : {}
    const priorWatchdog = agent.metadata?.sessionWatchdog && typeof agent.metadata.sessionWatchdog === 'object' && !Array.isArray(agent.metadata.sessionWatchdog)
      ? agent.metadata.sessionWatchdog as Record<string, unknown>
      : {}
    const result = evaluateSessionWatchdog({
      agentId: agent.id,
      family: normalizeAllowedAgent(agent.family) || agent.family,
      activityState: readStringValue(agent.metadata?.activityState),
      activityReason: readStringValue(agent.metadata?.activityReason),
      binding: bindings.get(agent.id) || null,
      task: task
        ? {
            id: task.id,
            title: task.title,
            status: task.status,
            inProgressSince: readStringValue(execution.inProgressSince) || task.updatedAt,
            lastActivityAt: readStringValue(execution.lastActivityAt) || readStringValue(execution.firstWorkEvidenceAt),
            firstWorkEvidenceAt: readStringValue(execution.firstWorkEvidenceAt)
          }
        : null,
      previousAlertAt: readStringValue(priorWatchdog.lastAlertAt),
      nowMs: options.nowMs,
      stallMs: options.stallMs,
      alertCooldownMs: options.alertCooldownMs
    })
    results.push(result)
    if (!result.shouldAlert) continue

    const alertedAt = new Date(options.nowMs ?? Date.now()).toISOString()

    // A pure warning left the finding's exact failure shape unaddressed: an agent that reports a
    // task started, then stops until the operator manually types c, because nothing besides a
    // human noticing the alert ever nudges it again (finding d8914d5a). When the stalled agent
    // has a live terminal binding, attempt one bounded resume wake into that pane before falling
    // back to a pure warning; alertCooldownMs (same window that gates re-alerting) also bounds
    // how often this can fire, so a genuinely long-running review/QA turn is not spammed.
    let actionExecuted = false
    let resumeWakeReason: string | undefined
    if (task) {
      const binding = bindings.get(agent.id)
      const target = binding ? buildTerminalBindingWakeTarget(binding) : null
      if (target) {
        const wake = await deps.sendResumeWakeAsync({
          workspaceId,
          agent,
          binding,
          target,
          taskId: task.id,
          title: task.title,
          reason: 'session_watchdog_stall_resume'
        })
        actionExecuted = wake.ok
        resumeWakeReason = wake.reason
      }
    }

    const sessionWatchdog = {
      status: result.status,
      reason: result.reason,
      recommendation: result.recommendation,
      taskId: result.taskId,
      taskTitle: result.taskTitle,
      stalledForMs: result.stalledForMs,
      lastAlertAt: alertedAt,
      actionExecuted,
      warningOnly: !actionExecuted
    }
    await deps.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { sessionWatchdog }
    })
    await alertSessionWatchdogAsync(deps, {
      workspaceId,
      result,
      alertedAt,
      actionExecuted,
      resumeWakeReason,
      emitChannelAlert: options.emitChannelAlert === true
    })
  }

  return results
}

export async function alertSessionWatchdogAsync(
  deps: TaskActivityWatchdogDeps,
  input: {
    workspaceId: string
    result: SessionWatchdogResult
    alertedAt: string
    emitChannelAlert: boolean
    actionExecuted?: boolean
    resumeWakeReason?: string
  }
): Promise<void> {
  const topic = `workspace/${input.workspaceId}/instructions`
  const taskPart = input.result.taskId
    ? ` for task "${input.result.taskTitle || input.result.taskId}" (${input.result.taskId})`
    : ''
  const actionExecuted = input.actionExecuted === true
  const message = actionExecuted
    ? `Session watchdog: agent ${input.result.agentId}${taskPart} appeared stalled. ` +
      `${input.result.reason}. Sent one bounded resume wake into its terminal binding.`
    : `Session watchdog warning: agent ${input.result.agentId}${taskPart} appears stalled. ` +
      `${input.result.reason}. ${input.result.recommendation}` +
      (input.resumeWakeReason ? ` (resume wake attempt refused: ${input.resumeWakeReason})` : '')
  const metadata = {
    type: 'instruction',
    kind: 'session_watchdog',
    agentId: input.result.agentId,
    taskId: input.result.taskId,
    taskTitle: input.result.taskTitle,
    reason: input.result.reason,
    recommendation: input.result.recommendation,
    actionExecuted,
    warningOnly: !actionExecuted,
    resumeWakeReason: input.resumeWakeReason,
    alertedAt: input.alertedAt
  }

  await deps.upsertSessionAsync({
    id: topic,
    title: topic,
    agent: 'system',
    metadata: { type: 'instructions', workspaceId: input.workspaceId }
  })
  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: message,
    metadata
  })
  if (input.emitChannelAlert && deps.channelSocketPath) {
    await deps.postChannelMessage({
      workspaceId: input.workspaceId,
      topic,
      message,
      metadata
    })
  }
}
