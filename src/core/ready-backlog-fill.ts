import type { MemoryDb } from '../db/index.js'
import type { TaskStatus } from '../tasks/status.js'
import type { AgentInstanceRecord } from './agents-service.js'
import { readStringValue } from './metadata-utils.js'
import { decideReadyBacklogCheckpoint } from './ready-backlog-checkpoint.js'
import type { SchedulerTaskWriteInput } from './scheduler-task-decisions.js'
import { isNonLeadExecutableSchedulerWakeTask } from './scheduler-wake.js'
import type { MemoryServiceOptions } from './service-options.js'
import { getBacklogPromotionHold } from './task-graph-portfolio.js'
import type { TaskGraph, TaskRecord } from './task-record-types.js'
import { isSummaryTaskMetadata } from './task-stage-routing.js'
import { sortTasksForPullOrder } from './task-visibility.js'
import { isWaitingForHuman } from './work-conservation.js'

/** Per-workspace notices already raised, so each is sent once until its condition clears. */
export interface ReadyBacklogState {
  exhaustionNotices: Map<string, symbol>
  leadNoBindingWorkspaces: Set<string>
  checkpointSuppression: Map<string, string>
}

// MCP requests reconstruct a service view over the same database. Share the
// exhaustion period with those views and the background scheduler.
const exhaustionNoticesByDb = new WeakMap<MemoryDb, Map<string, symbol>>()

export function createReadyBacklogState(db: MemoryDb): ReadyBacklogState {
  let exhaustionNotices = exhaustionNoticesByDb.get(db)
  if (!exhaustionNotices) {
    exhaustionNotices = new Map<string, symbol>()
    exhaustionNoticesByDb.set(db, exhaustionNotices)
  }
  return {
    exhaustionNotices,
    leadNoBindingWorkspaces: new Set<string>(),
    checkpointSuppression: new Map<string, string>()
  }
}

export interface BacklogDecision {
  outcome: 'promoted' | 'held'
  reasonCode: string
  notes: string
  nextStatus?: TaskStatus
}

export interface ReadyBacklogDeps {
  options: Pick<MemoryServiceOptions, 'wakeReadyLowWatermark'>
  state: ReadyBacklogState
  getTaskGraphAsync(listId: string): Promise<TaskGraph>
  createTaskAsync(input: unknown): Promise<TaskRecord>
  ensureControlTopicAsync(topic: string, workspaceId: string): Promise<void>
  addMessageAsync(input: unknown): Promise<void>
  logEvent(event: { action: string; entity: string; entityId?: string; metadata?: Record<string, unknown> }): void
  maybeWakeLeadForEventAsync(workspaceId: string, eventDetails: string, taskId?: string): void
  writeSchedulerTaskStateAsync(workspaceId: string, task: TaskRecord, input: SchedulerTaskWriteInput): Promise<boolean>
  recordBacklogDecisionAsync(workspaceId: string, task: TaskRecord, decision: BacklogDecision): Promise<void>
  // Lead terminal-reachability policy stays on the service; this leaf only consumes its answer.
  resolveReachableLeadCheckpointAssignment(workspaceId: string): Promise<{ agent: AgentInstanceRecord; target: string } | null>
}

export async function fillWorkspaceReadyBacklogAsync(deps: ReadyBacklogDeps, workspaceId: string, listId: string): Promise<void> {
  const graph = await deps.getTaskGraphAsync(listId)
  const threshold = Math.max(0, deps.options.wakeReadyLowWatermark ?? 1)
  const executableReadyCount = graph.tasks.filter((task) => isNonLeadExecutableSchedulerWakeTask(task)).length
  if (executableReadyCount >= threshold) {
    deps.state.exhaustionNotices.delete(listId)
    deps.state.checkpointSuppression.delete(workspaceId)
    return
  }

  const candidates = sortTasksForPullOrder(
    graph,
    graph.tasks.filter((task) => task.status === 'draft' || task.status === 'blocked')
  )

  if (candidates.length === 0) {
    const summaryTasks = graph.tasks.filter(task => isSummaryTaskMetadata(task.metadata))
    if (summaryTasks.length > 0 && summaryTasks.every(task => task.status === 'done' || task.status === 'cancelled')) return
    await recordReadyBacklogExhaustedAsync(deps, workspaceId, listId, executableReadyCount, threshold)
    return
  }
  deps.state.exhaustionNotices.delete(listId)

  const preparable: TaskRecord[] = []
  for (const task of candidates) {
    const hold = getBacklogPromotionHold(task, graph)
    if (hold) {
      await deps.recordBacklogDecisionAsync(workspaceId, task, {
        outcome: 'held',
        reasonCode: hold.reasonCode,
        notes: hold.notes
      })
      continue
    }
    preparable.push(task)
    await deps.recordBacklogDecisionAsync(workspaceId, task, {
      outcome: 'held',
      reasonCode: 'awaiting_lead_checkpoint',
      notes: 'Executable backlog awaiting lead promotion via the ready-backlog checkpoint.'
    })
  }

  await ensureReadyBacklogCheckpointAsync(deps, workspaceId, listId, graph, {
    candidates,
    preparable,
    executableReadyCount,
    threshold
  })
}

async function ensureReadyBacklogCheckpointAsync(
  deps: ReadyBacklogDeps,
  workspaceId: string,
  listId: string,
  graph: TaskGraph,
  info: {
    candidates: TaskRecord[]
    preparable: TaskRecord[]
    executableReadyCount: number
    threshold: number
  }
): Promise<void> {
  const candidateIds = info.candidates.map((task) => task.id)
  const leadAssignment = info.preparable.length > 0
    ? await deps.resolveReachableLeadCheckpointAssignment(workspaceId)
    : null
  const existing = graph.tasks.find((task) =>
    readStringValue(task.metadata?.kind) === 'ready_backlog_checkpoint' &&
    task.status !== 'done' &&
    task.status !== 'cancelled'
  )

  if (existing) {
    const prevIds = Array.isArray(existing.metadata?.candidateTaskIds)
      ? (existing.metadata!.candidateTaskIds as unknown[]).map(String)
      : []
    const unchanged = prevIds.length === candidateIds.length && prevIds.every((id, index) => id === candidateIds[index])
    const existingAssignedLead = readStringValue(existing.metadata?.assignedAgentId)
    const assignmentUnchanged = (leadAssignment?.agent.id || undefined) === existingAssignedLead
    if (unchanged && assignmentUnchanged) return
    const metadata = {
      ...(existing.metadata || {}),
      candidateTaskIds: candidateIds,
      preparableTaskIds: info.preparable.map((task) => task.id),
      readyExecutableCount: info.executableReadyCount,
      readyLowWatermark: info.threshold,
      checkpointRefreshedAt: new Date().toISOString()
    }
    applyLeadCheckpointAssignmentMetadata(metadata, leadAssignment)
    await deps.writeSchedulerTaskStateAsync(workspaceId, existing, {
      metadata,
      eventReason: 'ready_backlog_checkpoint_refreshed'
    })
    return
  }

  // A below-watermark checkpoint can still need lead action when candidates need
  // preparation; the lead can clarify or route them even when none is currently
  // eligible for promotion. But when every candidate explicitly waits on a human,
  // metadata that would otherwise make one preparable must not trigger a checkpoint.
  if (info.candidates.length > 0 && info.candidates.every(task => isWaitingForHuman(task))) return

  const creationDecision = decideReadyBacklogCheckpoint({ tasks: graph.tasks, now: Date.now() })
  if (creationDecision.action === 'suppress') {
    await recordReadyBacklogCheckpointSuppressedAsync(deps, workspaceId, creationDecision.reason, info)
    return
  }
  deps.state.checkpointSuppression.delete(workspaceId)

  const checkpoint = await deps.createTaskAsync({
    listId,
    title: 'Replenish ready work: lead backlog checkpoint',
    description: `Executable ready work is below the configured low-watermark (${info.executableReadyCount}/${info.threshold}). Prepare and promote backlog so workers are not woken without actionable work.`,
    status: 'ready',
    priority: 1,
    complexity: 1,
    actorAgent: 'system',
    metadata: {
      workspaceId,
      kind: 'ready_backlog_checkpoint',
      requiredRoles: ['lead'],
      executionReady: true,
      readyExecutableCount: info.executableReadyCount,
      readyLowWatermark: info.threshold,
      candidateTaskIds: candidateIds,
      preparableTaskIds: info.preparable.map((task) => task.id),
      ...(leadAssignment
        ? {
            assignedAgentId: leadAssignment.agent.id,
            routing: {
              assignedAgentId: leadAssignment.agent.id,
              assignedDisplayName: leadAssignment.agent.displayName || leadAssignment.agent.id,
              claimMode: 'lead_backlog_checkpoint',
              assignedReason: 'reachable lead binding available for ready-backlog checkpoint',
              assignedAt: new Date().toISOString()
            }
          }
        : {}),
      acceptanceCriteria: [
        'Review the candidate backlog tasks listed in metadata.candidateTaskIds.',
        'For executable items, confirm acceptanceCriteria, testPlan, requiredRoles, priority, and complexity, then move them to ready/ready_for_review/ready_for_qa.',
        'If no backlog is genuinely promotable, cancel this checkpoint so the ready-backlog-exhausted status is recorded instead.'
      ],
      testPlan: [
        'Confirm at least one candidate task is promoted to an executable ready stage, or the checkpoint is closed with an exhausted note.'
      ]
    }
  })

  const topic = `workspace/${workspaceId}/lead`
  await deps.ensureControlTopicAsync(topic, workspaceId)
  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: `Ready-backlog checkpoint created: executable ready work (${info.executableReadyCount}) is below the low-watermark (${info.threshold}). Lead must prepare/promote backlog. Candidates: ${candidateIds.length}.`,
    metadata: {
      type: 'instruction',
      kind: 'ready_backlog_checkpoint',
      checkpointTaskId: checkpoint.id,
      candidateTaskIds: candidateIds,
      audience: [{ type: 'role', role: 'lead' }]
    }
  })
  deps.maybeWakeLeadForEventAsync(
    workspaceId,
    `Ready-backlog checkpoint: prepare backlog (${info.executableReadyCount}/${info.threshold} executable ready).`,
    checkpoint.id
  )
  if (!leadAssignment && info.preparable.length > 0) {
    await recordReadyBacklogLeadNoBindingAsync(deps, workspaceId, info.preparable.length)
  }
}

function applyLeadCheckpointAssignmentMetadata(
  metadata: Record<string, unknown>,
  leadAssignment: { agent: AgentInstanceRecord } | null
): void {
  if (!leadAssignment) {
    delete metadata.assignedAgentId
    const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
      ? { ...(metadata.routing as Record<string, unknown>) }
      : null
    if (routing?.claimMode === 'lead_backlog_checkpoint') {
      delete routing.assignedAgentId
      delete routing.assignedDisplayName
      delete routing.assignedReason
      delete routing.assignedAt
      metadata.routing = routing
    }
    return
  }

  metadata.assignedAgentId = leadAssignment.agent.id
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? { ...(metadata.routing as Record<string, unknown>) }
    : {}
  routing.assignedAgentId = leadAssignment.agent.id
  routing.assignedDisplayName = leadAssignment.agent.displayName || leadAssignment.agent.id
  routing.claimMode = 'lead_backlog_checkpoint'
  routing.assignedReason = 'reachable lead binding available for ready-backlog checkpoint'
  routing.assignedAt = new Date().toISOString()
  metadata.routing = routing
}

async function recordReadyBacklogLeadNoBindingAsync(deps: ReadyBacklogDeps, workspaceId: string, preparableCount: number): Promise<void> {
  if (deps.state.leadNoBindingWorkspaces.has(workspaceId)) return
  deps.state.leadNoBindingWorkspaces.add(workspaceId)
  const topic = `workspace/${workspaceId}/lead`
  await deps.ensureControlTopicAsync(topic, workspaceId)
  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: `Ready-backlog checkpoint has ${preparableCount} promotable candidate${preparableCount === 1 ? '' : 's'}, but no reachable lead terminal binding was available for an automated wake.`,
    metadata: {
      type: 'instruction',
      kind: 'ready_backlog_lead_binding_unavailable',
      preparableCount,
      audience: [{ type: 'role', role: 'lead' }]
    }
  })
}

async function recordReadyBacklogCheckpointSuppressedAsync(
  deps: ReadyBacklogDeps,
  workspaceId: string,
  reason: 'pipeline_in_flight' | 'recently_cancelled_debounce',
  info: { candidates: TaskRecord[]; executableReadyCount: number; threshold: number }
): Promise<void> {
  if (deps.state.checkpointSuppression.get(workspaceId) === reason) return
  deps.state.checkpointSuppression.set(workspaceId, reason)
  deps.logEvent({
    action: 'skip',
    entity: 'task',
    entityId: `ready_backlog_checkpoint:${workspaceId}`,
    metadata: {
      kind: 'ready_backlog_checkpoint_suppressed',
      reason,
      readyExecutableCount: info.executableReadyCount,
      readyLowWatermark: info.threshold,
      candidateCount: info.candidates.length
    }
  })
}

async function recordReadyBacklogExhaustedAsync(
  deps: ReadyBacklogDeps,
  workspaceId: string,
  listId: string,
  executableReadyCount: number,
  threshold: number
): Promise<void> {
  const notices = deps.state.exhaustionNotices
  if (notices.has(listId)) return
  const reservation = Symbol()
  notices.set(listId, reservation)
  const topic = `workspace/${workspaceId}/lead`
  try {
    await deps.ensureControlTopicAsync(topic, workspaceId)
    if (notices.get(listId) !== reservation) return
    await deps.addMessageAsync({
      sessionId: topic,
      role: 'system',
      content: `Ready-backlog exhausted: executable ready work (${executableReadyCount}) is below the low-watermark (${threshold}) and no backlog exists to replenish from.`,
      metadata: {
        type: 'instruction',
        kind: 'ready_backlog_exhausted',
        readyExecutableCount: executableReadyCount,
        readyLowWatermark: threshold,
        audience: [{ type: 'role', role: 'lead' }]
      }
    })
  } catch (error) {
    if (notices.get(listId) === reservation) notices.delete(listId)
    throw error
  }
  deps.maybeWakeLeadForEventAsync(
    workspaceId,
    `Ready-backlog exhausted (${executableReadyCount}/${threshold}); no backlog to promote.`
  )
}

export async function recordBacklogDecisionAsync(
  deps: ReadyBacklogDeps,
  workspaceId: string,
  task: TaskRecord,
  decision: BacklogDecision
): Promise<void> {
  const existingBacklogDecision = task.metadata?.backlogDecision as Record<string, unknown> | undefined
  const existingDispatchDecision = task.metadata?.dispatchDecision as Record<string, unknown> | undefined
  if (
    decision.outcome === 'held' &&
    readStringValue(existingBacklogDecision?.reasonCode) === decision.reasonCode &&
    readStringValue(existingBacklogDecision?.outcome) === 'held' &&
    readStringValue(existingDispatchDecision?.reasonCode) === decision.reasonCode &&
    readStringValue(existingDispatchDecision?.outcome) === 'held'
  ) {
    return
  }

  const now = new Date().toISOString()
  const metadata: Record<string, unknown> = {
    ...(task.metadata || {}),
    backlogDecision: {
      at: now,
      outcome: decision.outcome,
      taskId: task.id,
      taskTitle: task.title,
      reasonCode: decision.reasonCode,
      notes: decision.notes,
      fromStatus: task.status,
      ...(decision.nextStatus ? { toStatus: decision.nextStatus } : {})
    },
    dispatchDecision: {
      at: now,
      outcome: decision.outcome === 'promoted' ? 'ready' : 'held',
      taskId: task.id,
      taskTitle: task.title,
      reasonCode: decision.reasonCode,
      notes: decision.notes
    }
  }
  if (decision.nextStatus === 'ready') {
    delete metadata.blockedReason
  }

  await deps.writeSchedulerTaskStateAsync(workspaceId, task, {
    status: decision.nextStatus,
    metadata,
    eventReason: `backlog_${decision.outcome}_${decision.reasonCode}`
  })
}
