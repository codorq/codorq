import { readTaskActivityAt } from './task-activity-clock.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { AgentRole } from '../agents.js'
import { getImpliedRoleForReadyStatus, type TaskStatus } from '../tasks/status.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { LiveEventType } from './event-bus.js'
import { normalizeAgentRoles, readStringValue } from './metadata-utils.js'
import * as releases from './releases.js'
import { stampAssignmentRecoveryProvenance } from './assignment-recovery-store.js'
import { describeSchedulerAssignmentRoleMismatch } from './scheduler-assignment.js'
import type { StaleDirectAssignment } from './scheduler-wake.js'
import type { MemoryServiceOptions } from './service-options.js'
import { readSodSourceFallbackSelection, withoutSodSourceFallbackSelection } from './sod-source-fallback.js'
import { withNamespace } from './task-metadata-merge.js'
import type { TaskGraph, TaskRecord } from './task-record-types.js'
import { isLeadLaneCoordinationContainer, isSchedulerWakeStatus, isStaleAssignedNotClaimedHold } from './task-visibility.js'

const SYSTEM_TASK_PROVENANCE_SCHEDULER = 'system:scheduler'

export interface SchedulerTaskDecisionDeps {
  options: Pick<MemoryServiceOptions, 'namespace'>
  getAdapter(): StorageAdapter
  insertTaskEventAsync(listId: string, taskId: string | undefined, eventType: string, actorAgent?: string, payload?: Record<string, unknown>): Promise<void>
  invalidateCaches(workspaceId: string): void
  publishLiveEvent(type: LiveEventType, workspaceId: string | undefined, payload: Record<string, unknown>): void
  isTaskReleaseEligibleForNewClaimAsync(taskId: string): Promise<boolean>
  ensureControlTopicAsync(topic: string, workspaceId: string): Promise<void>
  addMessageAsync(input: unknown): Promise<void>
  maybeWakeLeadForEventAsync(workspaceId: string, eventDetails: string, taskId?: string): void
  alertWorkflowViolationAsync(input: {
    workspaceId: string
    taskId: string
    title: string
    actorAgentId: string
    actorDisplayName: string
    error: string
    headline?: string
    kind?: string
  }): Promise<void>
  writeSchedulerTaskStateAsync(workspaceId: string, task: TaskRecord, input: SchedulerTaskWriteInput): Promise<boolean>
  writeSchedulerTaskSnapshotAsync(workspaceId: string, task: TaskRecord, input: SchedulerTaskWriteInput): Promise<TaskRecord | null>
  resolveDispatchRefusalAsync(workspaceId: string, task: TaskRecord, resolution: string): Promise<TaskRecord | null>
  emitLeadLaneCoordinationActionAsync(workspaceId: string, task: TaskRecord): Promise<boolean>
  leadLaneCoordinationRoles(task: Pick<TaskRecord, 'status' | 'metadata'>): AgentRole[]
}

export interface SchedulerTaskWriteInput {
  status?: TaskStatus
  metadata: Record<string, unknown>
  eventReason: string
  requireReleaseEligibility?: boolean
  expectedFindingGeneration?: string
}

/**
 * Record why actionable unassigned work found no agent this tick. Without this the
 * fan-out simply skipped the task, so a ready_for_qa item with no eligible agent was
 * indistinguishable from one nobody had looked at (task bc779c10). Rewrites only when
 * the reason changes, so a persistently unroutable task costs one record, not one per tick.
 */
export async function recordDispatchRefusalAsync(
  deps: SchedulerTaskDecisionDeps,
  workspaceId: string,
  task: TaskRecord,
  reasonCode: string,
  notes: string
): Promise<void> {
  // A release hold is an intentional delivery boundary, not a routing failure. Keep the
  // ordinary hold machinery authoritative and do not turn held work into lead-wake pressure.
  if (!await deps.isTaskReleaseEligibleForNewClaimAsync(task.id)) {
    await deps.resolveDispatchRefusalAsync(workspaceId, task, 'delivery_held')
    return
  }

  let existing = task.metadata?.dispatchDecision as Record<string, unknown> | undefined
  if (readStringValue(existing?.outcome) === 'no_eligible_agent' &&
    readStringValue(existing?.taskStatus) !== task.status) {
    const resolved = await deps.resolveDispatchRefusalAsync(workspaceId, task, 'stage_changed')
    if (!resolved) return
    task = resolved
    existing = task.metadata?.dispatchDecision as Record<string, unknown> | undefined
  }
  const sourceTaskIds = Array.isArray(task.metadata?.sourceTaskIds)
    ? task.metadata.sourceTaskIds.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    : []
  const requiredRoles = Array.isArray(task.metadata?.requiredRoles)
    ? task.metadata.requiredRoles.filter((role): role is string => typeof role === 'string')
    : []
  const nextAction = reasonCode === 'separation_of_duties'
    ? sourceTaskIds.length > 0
      ? `Route to an independent ${requiredRoles.join('/') || 'stage'} agent, or use the audited source-provenance fallback only when authorized.`
      : `Route to an independent agent with ${requiredRoles.join('/') || 'the stage'} role; do not bypass separation of duties.`
    : reasonCode === 'awaiting_stronger_agent'
      ? `Route to an eligible ${requiredRoles.join('/') || 'stage'} agent that meets the task capability floor.`
      : reasonCode === 'agent_occupied' || reasonCode === 'agent_waiting_for_human'
        ? `Wait for an eligible ${requiredRoles.join('/') || 'stage'} agent to become available, or route to another eligible agent.`
        : `Route to an available agent with ${requiredRoles.join('/') || 'the stage'} role after addressing the listed refusal reasons.`
  const previousRoles = Array.isArray(existing?.requiredRoles) ? existing!.requiredRoles as unknown[] : []
  const sameRoles = previousRoles.length === requiredRoles.length && previousRoles.every((role, index) => role === requiredRoles[index])
  const unchanged = readStringValue(existing?.outcome) === 'no_eligible_agent' &&
    readStringValue(existing?.reasonCode) === reasonCode &&
    readStringValue(existing?.taskTitle) === task.title &&
    readStringValue(existing?.taskStatus) === task.status &&
    readStringValue(existing?.notes) === notes &&
    sameRoles

  if (!unchanged) {
    const priorGeneration = Number(existing?.generation)
    const metadata: Record<string, unknown> = {
      ...(task.metadata || {}),
      dispatchDecision: {
        at: new Date().toISOString(),
        outcome: 'no_eligible_agent',
        taskId: task.id,
        taskTitle: task.title,
        taskStatus: task.status,
        requiredRoles,
        reasonCode,
        notes,
        nextAction,
        generation: Number.isFinite(priorGeneration) && priorGeneration > 0 ? priorGeneration + 1 : 1
      }
    }
    const written = await deps.writeSchedulerTaskStateAsync(workspaceId, task, {
      metadata,
      eventReason: `dispatch_no_eligible_agent_${reasonCode}_${task.status}`
    })
    if (!written) return
    task.metadata = metadata
    const topic = `workspace/${workspaceId}/lead`
    await deps.ensureControlTopicAsync(topic, workspaceId)
    await deps.addMessageAsync({
      sessionId: topic,
      role: 'system',
      content: `Lead attention: no eligible agent can take "${task.title}" at ${task.status}. Required role(s): ${requiredRoles.join(', ') || 'stage role'}. Refusal: ${reasonCode} — ${notes}. Next action: ${nextAction}`,
      metadata: {
        type: 'instruction',
        kind: 'dispatch_no_eligible_agent',
        workspaceId,
        taskId: task.id,
        taskTitle: task.title,
        taskStatus: task.status,
        requiredRoles,
        reasonCode,
        refusalReasons: notes,
        nextAction,
        generation: (Number.isFinite(priorGeneration) && priorGeneration > 0 ? priorGeneration + 1 : 1),
        audience: [{ type: 'role', role: 'lead' }]
      }
    })
    if (reasonCode === 'separation_of_duties' && sourceTaskIds.length > 0) {
      await deps.addMessageAsync({
        sessionId: topic,
        role: 'system',
        content: `Integration task "${task.title}" remains unassigned because every available stage actor is excluded by separation of duties inherited from source task(s) ${sourceTaskIds.join(', ')}. Assign an independent reviewer or QA agent, or authorize the audited source-provenance fallback with task_update metadata.routing.sodSourceFallback = { authorize: true, reason }. It reaches source reviewers/QA only; add allowSourceImplementers: true to admit source implementers, or allowedAgentIds to name the agents.`,
        metadata: {
          type: 'instruction',
          kind: 'dispatch_sod_exhausted',
          taskId: task.id,
          taskTitle: task.title,
          sourceTaskIds,
          reasonCode,
          audience: [{ type: 'role', role: 'lead' }]
        }
      })
    }
  }

  // Re-derive every tick, even when the durable notice is unchanged. This lets a refused lead
  // wake retry after a task-local wait or transient pane condition clears, including after restart.
  // The normal lead fingerprint/cooldown and terminal-safety checks bound delivery attempts.
  deps.maybeWakeLeadForEventAsync(
    workspaceId,
    `No eligible agent for "${task.title}" at ${task.status}; required role(s): ${requiredRoles.join(', ') || 'stage role'}; refusal: ${reasonCode}; next action: ${nextAction}.`,
    task.id
  )
}

export async function resolveDispatchRefusalAsync(
  deps: SchedulerTaskDecisionDeps,
  workspaceId: string,
  task: TaskRecord,
  resolution: string
): Promise<TaskRecord | null> {
  const existing = task.metadata?.dispatchDecision as Record<string, unknown> | undefined
  if (readStringValue(existing?.outcome) !== 'no_eligible_agent') return task
  const metadata: Record<string, unknown> = {
    ...(task.metadata || {}),
    dispatchDecision: {
      ...existing,
      outcome: 'resolved',
      resolvedAt: new Date().toISOString(),
      resolution,
      taskStatus: task.status
    }
  }
  const written = await deps.writeSchedulerTaskSnapshotAsync(workspaceId, task, {
    metadata,
    // Closing an obsolete refusal is scheduler bookkeeping, not a new claim. Keep the
    // status/version CAS so stale snapshots cannot overwrite task state, but let this
    // cleanup run when a release hold is the reason the task is no longer dispatchable.
    eventReason: `dispatch_refusal_resolved_${resolution}`
  })
  if (!written) return null
  const topic = `workspace/${workspaceId}/lead`
  await deps.ensureControlTopicAsync(topic, workspaceId)
  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: `Resolved lead attention: "${task.title}" is no longer awaiting an eligible-agent route (${resolution}).`,
    metadata: {
      type: 'event',
      kind: 'dispatch_no_eligible_agent_resolved',
      workspaceId,
      taskId: task.id,
      taskTitle: task.title,
      taskStatus: task?.status,
      resolution,
      audience: [{ type: 'role', role: 'lead' }]
    }
  })
  return written
}

export async function retireSodSourceFallbackSelectionAsync(
  deps: SchedulerTaskDecisionDeps,
  workspaceId: string,
  task: TaskRecord,
  reason: 'selection_lapsed' | 'independent_candidate_available'
): Promise<void> {
  const selection = readSodSourceFallbackSelection(task.metadata)
  if (!selection) return
  const metadata = withoutSodSourceFallbackSelection({ ...(task.metadata || {}) })
  const pinnedToSelected = readStringValue(metadata.assignedAgentId) === selection.selectedAgentId
  if (pinnedToSelected) {
    delete metadata.assignedAgentId
    delete metadata.assignedDisplayName
    delete metadata.assignedClaim
    const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
      ? { ...(metadata.routing as Record<string, unknown>) }
      : null
    if (routing) {
      delete routing.assignedAgentId
      delete routing.assignedDisplayName
      metadata.routing = routing
    }
  }
  metadata.dispatchDecision = {
    at: new Date().toISOString(),
    outcome: 'held',
    taskId: task.id,
    taskTitle: task.title,
    reasonCode: `sod_source_fallback_${reason}`,
    notes: reason === 'independent_candidate_available'
      ? `An independent agent became eligible, so the source-provenance fallback selection of ${selection.selectedAgentId} was retired and the task will be routed independently.`
      : `The unclaimed source-provenance fallback selection of ${selection.selectedAgentId} lapsed and was retired; the task will be re-assessed.`
  }
  const written = await deps.writeSchedulerTaskStateAsync(workspaceId, task, {
    metadata,
    eventReason: `sod_source_fallback_${reason}`
  })
  if (written) task.metadata = metadata
}

export async function escalateStaleDirectAssignmentAsync(
  deps: SchedulerTaskDecisionDeps,
  workspaceId: string,
  task: TaskRecord,
  stale: StaleDirectAssignment,
  eligibleRoles: AgentRole[]
): Promise<boolean> {
  const existing = task.metadata?.staleAssignmentEscalation as Record<string, unknown> | undefined
  if (readStringValue(existing?.reason) === stale.reason && readStringValue(existing?.staleAgentId) === stale.assignedAgentId) return false
  const escalation = { at: new Date().toISOString(), taskId: task.id, taskTitle: task.title, staleAgentId: stale.assignedAgentId, staleDisplayName: readStringValue(task.metadata?.assignedDisplayName) || stale.assignedAgentId, reason: stale.reason, disposition: stale.disposition, detail: stale.detail, eligibleRoles, action: 'lead_alert' }
  const metadata: Record<string, unknown> = { ...(task.metadata || {}), staleAssignmentEscalation: escalation, dispatchDecision: { at: escalation.at, outcome: 'stale_assignee', taskId: task.id, taskTitle: task.title, reasonCode: stale.reason, notes: `${stale.detail} Disposition: ${stale.disposition}. Eligible roles: ${eligibleRoles.join(', ') || 'none'}.` } }
  if (stale.disposition === 'clear_pin') {
    delete metadata.assignedAgentId
    delete metadata.assignedDisplayName
    delete metadata.assignedClaim
    const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing) ? { ...(metadata.routing as Record<string, unknown>) } : null
    if (routing) { delete routing.assignedAgentId; delete routing.assignedDisplayName; metadata.routing = routing }
  }
  await deps.writeSchedulerTaskStateAsync(workspaceId, task, { metadata, eventReason: `stale_direct_assignment_${stale.reason}` })
  task.metadata = metadata
  await deps.alertWorkflowViolationAsync({ workspaceId, taskId: task.id, title: task.title, actorAgentId: stale.assignedAgentId, actorDisplayName: escalation.staleDisplayName, kind: 'stale_assignment', headline: `STALE ASSIGNMENT: "${task.title.slice(0, 40)}" is pinned to ${escalation.staleDisplayName} (${stale.reason}); pin ${stale.disposition === 'clear_pin' ? 'cleared for role routing' : 'held'}. Eligible roles: ${eligibleRoles.join(', ') || 'none'}.`, error: stale.detail })
  return stale.disposition === 'clear_pin'
}

/**
 * Drop a stale-assignment record once its assignee is usable again, so a recovered agent does not
 * leave the task reading as a routing problem forever.
 */
export async function clearStaleAssignmentEscalationAsync(deps: SchedulerTaskDecisionDeps, workspaceId: string, task: TaskRecord): Promise<void> {
  if (!task.metadata?.staleAssignmentEscalation) return
  const metadata: Record<string, unknown> = { ...(task.metadata || {}) }
  delete metadata.staleAssignmentEscalation
  await deps.writeSchedulerTaskStateAsync(workspaceId, task, {
    metadata,
    eventReason: 'stale_direct_assignment_recovered'
  })
  task.metadata = metadata
}

export function leadLaneCoordinationRoles(task: Pick<TaskRecord, 'status' | 'metadata'>): AgentRole[] {
  const impliedRole = getImpliedRoleForReadyStatus(task.status)
  if (impliedRole) return [impliedRole]
  const requiredRoles = normalizeAgentRoles(task.metadata?.requiredRoles)
  if (requiredRoles.length > 0 && requiredRoles.every((role) => role === 'lead')) return ['dev']
  return requiredRoles.length > 0 ? requiredRoles : ['dev']
}

export async function emitLeadLaneCoordinationActionAsync(deps: SchedulerTaskDecisionDeps, workspaceId: string, task: TaskRecord): Promise<boolean> {
  if (isStaleAssignedNotClaimedHold(task)) {
    // A fresh assignedAgentId means the lead/reviewer already reassigned this
    // task since the loop breaker fired; clear the stale hold instead of
    // silently re-unassigning the new pin (AC1/AC3).
    const metadata: Record<string, unknown> = { ...(task.metadata || {}) }
    delete metadata.backlogDecision
    delete metadata.dispatchDecision
    await deps.writeSchedulerTaskStateAsync(workspaceId, task, {
      metadata,
      eventReason: 'assigned_not_claimed_hold_cleared_on_reassignment'
    })
    task.metadata = metadata
    return false
  }
  if (!isLeadLaneCoordinationContainer(task)) return false
  const existingAction = task.metadata?.leadDecompositionAction &&
    typeof task.metadata.leadDecompositionAction === 'object' &&
    !Array.isArray(task.metadata.leadDecompositionAction)
    ? task.metadata.leadDecompositionAction as Record<string, unknown>
    : null
  const existingReason = readStringValue(existingAction?.reasonCode)
  const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
  if (existingReason === 'lead_lane_decomposition_required' && !assignedAgentId) return false

  const now = new Date().toISOString()
  const roles = deps.leadLaneCoordinationRoles(task)
  const routing = task.metadata?.routing && typeof task.metadata.routing === 'object' && !Array.isArray(task.metadata.routing)
    ? { ...(task.metadata.routing as Record<string, unknown>) }
    : {}
  delete routing.assignedAgentId
  delete routing.assignedDisplayName

  const metadata: Record<string, unknown> = {
    ...(task.metadata || {}),
    routing,
    backlogDecision: {
      at: now,
      outcome: 'held',
      taskId: task.id,
      taskTitle: task.title,
      reasonCode: 'lead_lane_decomposition_required',
      notes: `Coordination container is not directly executable; lead must decompose/promote executable work for roles ${roles.join(', ')}.`
    },
    dispatchDecision: {
      at: now,
      outcome: 'held',
      taskId: task.id,
      taskTitle: task.title,
      reasonCode: 'lead_lane_decomposition_required',
      neededRoles: roles,
      notes: `Lead-lane container held instead of ordinary dispatch; create or promote executable child tasks for roles ${roles.join(', ')}.`
    },
    leadDecompositionAction: {
      at: now,
      reasonCode: 'lead_lane_decomposition_required',
      taskId: task.id,
      taskTitle: task.title,
      neededRoles: roles
    }
  }
  delete metadata.assignedAgentId
  delete metadata.assignedDisplayName
  delete metadata.assignedClaim
  if (assignedAgentId) stampAssignmentRecoveryProvenance(metadata, task.metadata || {}, task.status, assignedAgentId, now)

  await deps.writeSchedulerTaskStateAsync(workspaceId, task, {
    metadata,
    eventReason: 'lead_lane_decomposition_required'
  })

  const topic = `workspace/${workspaceId}/lead`
  await deps.ensureControlTopicAsync(topic, workspaceId)
  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: `Lead decomposition needed: "${task.title}" is a coordination container, not executable agent work. Open/promote child tasks for roles ${roles.join(', ')}.`,
    metadata: {
      type: 'instruction',
      kind: 'lead_lane_decomposition_required',
      taskId: task.id,
      taskTitle: task.title,
      neededRoles: roles,
      audience: [{ type: 'role', role: 'lead' }]
    }
  })
  return true
}

export async function holdLeadLaneCoordinationContainersAsync(deps: SchedulerTaskDecisionDeps, workspaceId: string, graph: TaskGraph): Promise<boolean> {
  let held = false
  for (const task of graph.tasks) {
    if (await deps.emitLeadLaneCoordinationActionAsync(workspaceId, task)) {
      held = true
    }
  }
  return held
}

export async function writeSchedulerTaskStateAsync(
  deps: SchedulerTaskDecisionDeps,
  workspaceId: string,
  task: TaskRecord,
  input: {
    status?: TaskStatus
    metadata: Record<string, unknown>
    eventReason: string
    requireReleaseEligibility?: boolean
    expectedFindingGeneration?: string
  }
): Promise<boolean> {
  return Boolean(await deps.writeSchedulerTaskSnapshotAsync(workspaceId, task, input))
}

export async function writeSchedulerTaskSnapshotAsync(
  deps: SchedulerTaskDecisionDeps,
  workspaceId: string,
  task: TaskRecord,
  input: {
    status?: TaskStatus
    metadata: Record<string, unknown>
    eventReason: string
    requireReleaseEligibility?: boolean
    expectedFindingGeneration?: string
  }
): Promise<TaskRecord | null> {
  const nextStatus = input.status || task.status
  const observedUpdatedAtMs = Date.parse(task.updatedAt)
  const nowMs = Date.now()
  // The status guard alone lets two scheduler snapshots of the same row both win. Advance the
  // row version even when both writes land in the same millisecond, then compare that version in
  // the UPDATE so a stale scheduler writer cannot replace newer metadata wholesale.
  const now = new Date(Number.isFinite(observedUpdatedAtMs)
    ? Math.max(nowMs, observedUpdatedAtMs + 1)
    : nowMs).toISOString()
  const metadataJson = JSON.stringify(withNamespace({
    ...input.metadata,
    schedulerActivity: {
      rowVersion: now,
      lastActivityAt: nextStatus === task.status ? readTaskActivityAt(task) : now
    }
  }, deps.options.namespace))
  // A same-millisecond actor update may leave updated_at unchanged. Compare the
  // observed metadata too; formatting differences intentionally fail closed.
  const observedMetadataJson = JSON.stringify(task.metadata || {})
  const writtenTask: TaskRecord = {
    ...task, status: nextStatus, updatedAt: now, metadata: JSON.parse(metadataJson)
  }
  const previousStatus = task.status
  const adapter = deps.getAdapter()
  const releaseGuard = input.requireReleaseEligibility
    ? ` AND EXISTS (SELECT 1 FROM tasks t LEFT JOIN releases r ON r.id = t.release_id WHERE t.id = tasks.id AND ${releases.RELEASE_CLAIM_SQL_PREDICATE})`
    : ''
  const generationGuard = input.expectedFindingGeneration === undefined ? '' :
    adapter.engine === 'sqlite' ? ' AND CAST(finding_generation AS TEXT) = ?' : ' AND finding_generation::text = $9'
  // Guard on both status and row version observed in the snapshot: scheduler writes run detached
  // and must not clobber either a concurrent actor transition or a same-status metadata write.
  if (adapter.engine === 'sqlite') {
    const result = adapter.requireSqlite()
      .prepare(`UPDATE tasks SET status = ?, updated_at = ?, metadata_json = ?, last_mcp_session_id = ? WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = ?${generationGuard}${releaseGuard}`)
      .run(nextStatus, now, metadataJson, SYSTEM_TASK_PROVENANCE_SCHEDULER, task.id, task.status, task.updatedAt, observedMetadataJson, ...(input.expectedFindingGeneration === undefined ? [] : [input.expectedFindingGeneration]))
    if (result.changes === 0) return null
  } else {
    const result = await adapter.requirePostgres().query(
      `UPDATE tasks SET status = $1, updated_at = $2, metadata_json = $3, last_mcp_session_id = $4 WHERE id = $5 AND status = $6 AND updated_at = $7 AND COALESCE(metadata_json, '{}') = $8${generationGuard}${releaseGuard}`,
      [nextStatus, now, metadataJson, SYSTEM_TASK_PROVENANCE_SCHEDULER, task.id, task.status, task.updatedAt, observedMetadataJson, ...(input.expectedFindingGeneration === undefined ? [] : [input.expectedFindingGeneration])]
    )
    if ((result.rowCount ?? 0) === 0) return null
  }
  // Never mutate this caller snapshot. Detached writers can share a TaskRecord across
  // overlapping attempts, so a winner's refreshed updatedAt must not become a stale loser's
  // compare value. A following stage can use the separate snapshot of this writer's own commit;
  // it must never reload an unrelated newer winner and adopt that winner's CAS authority.
  await deps.insertTaskEventAsync(task.listId, task.id, 'task_updated', 'system', {
    ...(nextStatus !== previousStatus ? { status: { from: previousStatus, to: nextStatus } } : {}),
    metadata: { updated: true },
    scheduler: { reason: input.eventReason }
  })
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('task.updated', workspaceId, {
    taskId: task.id,
    title: task.title,
    status: nextStatus,
    changes: {
      ...(nextStatus !== previousStatus ? { status: { from: previousStatus, to: nextStatus } } : {}),
      metadata: { updated: true }
    },
    actorAgentId: null
  })
  return writtenTask
}

export async function repairStageInvalidAssignmentPinsAsync(
  deps: SchedulerTaskDecisionDeps,
  workspaceId: string,
  graph: TaskGraph,
  agents: AgentInstanceRecord[]
): Promise<boolean> {
  let repaired = false
  const activeAgentById = new Map(
    agents
      .filter((agent) => agent.status === 'active' || agent.status === 'idle')
      .map((agent) => [agent.id, agent])
  )

  for (const task of graph.tasks) {
    if (!isSchedulerWakeStatus(task.status)) continue
    if (task.blockedBy.length > 0) continue
    const assignedAgentId = readStringValue(task.metadata?.assignedAgentId)
    if (!assignedAgentId) continue
    const assignedAgent = activeAgentById.get(assignedAgentId)
    const roleMismatch = assignedAgent
      ? describeSchedulerAssignmentRoleMismatch(task, assignedAgent)
      : `assigned agent ${assignedAgentId} is not active`
    if (!roleMismatch) continue
    const impliedRole = getImpliedRoleForReadyStatus(task.status)
    const requiredRoles = impliedRole
      ? [impliedRole]
      : normalizeAgentRoles(task.metadata?.requiredRoles)
    const routingRoles = requiredRoles.length > 0 ? requiredRoles : ['dev']
    const reasonCode = impliedRole ? 'invalid_assignment_for_stage' : 'invalid_assignment_for_roles'

    const routing = task.metadata?.routing && typeof task.metadata.routing === 'object' && !Array.isArray(task.metadata.routing)
      ? { ...(task.metadata.routing as Record<string, unknown>) }
      : {}
    if (task.status === 'ready_for_review' && !readStringValue(routing.implementerFamily)) {
      routing.implementerFamily = assignedAgent?.family || 'unknown'
    }
    if (task.status === 'ready_for_qa' && !readStringValue(routing.reviewerFamily)) {
      routing.reviewerFamily = assignedAgent?.family || 'unknown'
    }
    delete routing.assignedAgentId
    delete routing.assignedDisplayName
    routing.requiredRoles = routingRoles

    const now = new Date().toISOString()
    const metadata: Record<string, unknown> = {
      ...(task.metadata || {}),
      requiredRoles: routingRoles,
      routing,
      dispatchDecision: {
        at: now,
        outcome: 'held',
        taskId: task.id,
        taskTitle: task.title,
        reasonCode,
        previousAssignedAgentId: assignedAgentId,
        previousAssignedDisplayName: assignedAgent?.displayName || assignedAgentId,
        notes: `Cleared incompatible assignment pin: ${roleMismatch}.`
      }
    }
    delete metadata.assignedAgentId
    delete metadata.assignedDisplayName

    await deps.writeSchedulerTaskStateAsync(workspaceId, task, {
      metadata,
      eventReason: reasonCode
    })
    repaired = true
  }

  return repaired
}
