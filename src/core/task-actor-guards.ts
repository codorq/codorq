import { currentCorePrincipal, coreRequestActorView } from './credentials/execution-context.js'
import { sodExceptionFor } from './sod-exception.js'
import { existsSync, realpathSync } from 'node:fs'
import { assertIntegrationOwnerWrite, roundQaResultPostgres, roundQaResultSqlite, type RoundQaResult } from './delivery-guards.js'
import { deliveryReceiptProblems } from './delivery-receipt.js'
import { involvesRetainedCleanup, loadCoResidentSourcesPostgres, loadCoResidentSourcesSqlite } from './retained-source.js'
import { assertReplacementStageIndependence, assertReplacementStageIndependenceAsync, readReplacementParticipantIds, readReplacementParticipantIdsAsync } from './replacement-lineage.js'
import {
  AGENT_ROLES,
  agentSatisfiesRequiredRoles,
  roleSatisfies,
  type AgentRole
} from '../agents.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { RuntimeLogger } from '../runtime/logger.js'
import {
  getRequiredRoleForTargetStatus,
  type TaskStatus
} from '../tasks/status.js'
import type { AgentInstanceRecord } from './agents-service.js'
import {
  computeAgentIsLive,
  DEFAULT_AGENT_HEARTBEAT_TTL_MS
} from './agent-liveness.js'
import {
  isStaleTimestamp,
  normalizeStringArray,
  readStringValue
} from './metadata-utils.js'
import { readWorkspaceFamilyPause } from './scheduler-assignment.js'
import {
  allowsSodRelaxation,
  isSummaryTaskMetadata,
  violatesStageSeparationOfDuties
} from './task-stage-routing.js'
import type { WorkspaceRecord } from './workspaces.js'
import { classifyWorkflowRefusal } from './workflow-refusal.js'

type SessionRecord = {
  updatedAt: string
}

type RuntimeSessionRecord = {
  agentId?: string
  workspaceId?: string
}

type ChannelMessageInput = {
  topic: string
  message: string
  sender?: string
  metadata?: Record<string, unknown>
  workspaceId?: string
}

type IdentityConflictInput = {
  operation: string
  workspaceId: string
  actorAgentId: string
  runtimeSessionId: string
  occupantAgentId?: string
  detail?: string
}

export interface TaskActorGuardsDeps {
  db: any
  options: {
    agentWorktree?: { baseDir?: string }
    agentHeartbeatTtlMs?: number
    channelSocketPath?: string
    runtimeLogger?: RuntimeLogger
  }
  getAdapter(): StorageAdapter
  postChannelMessage(input: ChannelMessageInput): Promise<void>
  getWorkspaceById(workspaceId: string): WorkspaceRecord | null
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  upsertSession(input: unknown): void
  upsertSessionAsync(input: unknown): Promise<void>
  addMessage(input: unknown): void
  addMessageAsync(input: unknown): Promise<void>
  getAgentInstanceById(agentId: string): AgentInstanceRecord | null
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  listActiveAgentInstances(workspaceId: string): AgentInstanceRecord[]
  listActiveAgentInstancesAsync(workspaceId: string): Promise<AgentInstanceRecord[]>
  isReviewOrQaActorStatus(status: TaskStatus): boolean
  agentCoversStatusRole(agent: AgentInstanceRecord, status: TaskStatus): boolean
  currentMcpRuntimeSessionId(): string | undefined
  formatMcpActorIdentityConflict(input: IdentityConflictInput): string
  getRuntimeSessionById(sessionId: string): RuntimeSessionRecord | null
  getRuntimeSessionByIdAsync(sessionId: string): Promise<RuntimeSessionRecord | null>
  getSessionById(sessionId: string): SessionRecord | null
  getSessionByIdAsync(sessionId: string): Promise<SessionRecord | null>
}

export async function alertIntegrityViolation(
  deps: TaskActorGuardsDeps,
  input: {
    workspaceId: string
    taskId: string
    title?: string
    reason: string
    actorAgentId?: string
    detail?: string
  }
): Promise<void> {
  const taskLabel = input.title ? `${input.title} (${input.taskId})` : input.taskId
  const message = `🚨 INTEGRITY ALERT: ${input.reason} on task ${taskLabel}. Out-of-band state write detected.`
  const metadata = {
    type: 'instruction',
    priority: 'high',
    taskId: input.taskId,
    actorAgentId: input.actorAgentId,
    detail: input.detail
  }

  // Alert control channel for agents
  await deps.postChannelMessage({
    workspaceId: input.workspaceId,
    topic: `workspace/${input.workspaceId}/control`,
    message,
    metadata
  })

  // Alert human operator
  await deps.postChannelMessage({
    workspaceId: input.workspaceId,
    topic: `workspace/${input.workspaceId}/human`,
    message: `${message}${input.detail ? `\n\nDetail: ${input.detail}` : ''}`,
    metadata
  })

  deps.options.runtimeLogger?.warn('integrity-guard', 'violation-alerted', {
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    reason: input.reason
  })
}

type WorkflowAlertInput = {
  taskId: string
  title: string
  actorAgentId: string
  actorDisplayName: string
  error: string
  headline?: string
  kind?: string
}

// A plain refusal (no explicit kind) is classified, so the operator feed can keep routine,
// self-corrected tool misuse out of the operator's actions while integrity refusals stay visible.
function workflowAlertContent(input: WorkflowAlertInput, leadAgentId: string) {
  const kind = input.kind || 'workflow_alert'
  const refusal = kind === 'workflow_alert' ? classifyWorkflowRefusal(input.error) : undefined
  const headline = input.headline || (refusal?.class === 'integrity'
    ? `INTEGRITY REFUSAL: ${input.actorDisplayName} was refused on "${input.title}"; no change was made`
    : `WORKFLOW REFUSAL: ${input.actorDisplayName} was refused on "${input.title}"; no change was made`)
  return {
    message: `🚨 ${headline}`,
    metadata: {
      type: 'instruction',
      kind,
      taskId: input.taskId,
      actorAgentId: input.actorAgentId,
      error: input.error,
      ...(refusal ? { refusal } : {}),
      audience: [
        { type: 'agent', agentId: leadAgentId },
        { type: 'role', role: 'lead' }
      ]
    }
  }
}

export async function alertWorkflowViolationAsync(
  deps: TaskActorGuardsDeps,
  input: {
    workspaceId: string
    taskId: string
    title: string
    actorAgentId: string
    actorDisplayName: string
    error: string
    headline?: string
    kind?: string
  }
): Promise<void> {
  const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
  const leadAgentId = workspace?.leadAgentId
  if (!leadAgentId) return

  const topic = `workspace/${input.workspaceId}/instructions`
  const { message, metadata } = workflowAlertContent(input, leadAgentId)

  await deps.upsertSessionAsync({
    id: topic,
    title: topic,
    agent: 'system',
    metadata: { type: 'instructions', workspaceId: input.workspaceId }
  })

  await deps.addMessageAsync({
    sessionId: topic,
    role: 'system',
    content: `${message}. Error: ${input.error}`,
    metadata
  })

  if (deps.options.channelSocketPath) {
    void deps.postChannelMessage({
      workspaceId: input.workspaceId,
      topic,
      message: `${message}. Error: ${input.error}`,
      metadata
    })
  }

  deps.options.runtimeLogger?.warn('workflow-guard', 'violation-alerted', {
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    actorAgentId: input.actorAgentId
  })
}

export function alertWorkflowViolation(
  deps: TaskActorGuardsDeps,
  input: {
    workspaceId: string
    taskId: string
    title: string
    actorAgentId: string
    actorDisplayName: string
    error: string
    headline?: string
    kind?: string
  }
): void {
  const workspace = deps.getWorkspaceById(input.workspaceId)
  const leadAgentId = workspace?.leadAgentId
  if (!leadAgentId) return

  const topic = `workspace/${input.workspaceId}/instructions`
  const { message, metadata } = workflowAlertContent(input, leadAgentId)

  // Ensure the instruction topic exists as a session
  deps.upsertSession({
    id: topic,
    title: topic,
    agent: 'system',
    metadata: { type: 'instructions', workspaceId: input.workspaceId }
  })

  // Record message for durable recall (synchronous write to DB)
  deps.addMessage({
    sessionId: topic,
    role: 'system',
    content: `${message}. Error: ${input.error}`,
    metadata
  })

  // Async channel post (if configured)
  if (deps.options.channelSocketPath) {
    void deps.postChannelMessage({
      workspaceId: input.workspaceId,
      topic,
      message: `${message}. Error: ${input.error}`,
      metadata
    })
  }

  deps.options.runtimeLogger?.warn('workflow-guard', 'violation-alerted', {
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    actorAgentId: input.actorAgentId
  })
}

export function validateTaskAssignment(
  deps: TaskActorGuardsDeps,
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus
): void {
  if (status === 'draft') return
  if (!metadata) return
  const workspaceId = readStringValue(metadata.workspaceId)
  const assignedAgentId = readStringValue(metadata.assignedAgentId)
  if (!workspaceId || !assignedAgentId) return
  const workspace = deps.getWorkspaceById(workspaceId)
  const agent = deps.getAgentInstanceById(assignedAgentId)
  // forceAssignment waives the status-reachability check below, AND the paused/family-pause
  // checks further down (tests/agent-pause.test.ts pins this: assigning to a paused agent throws
  // without the flag and succeeds with it) — it is the sanctioned escape hatch for both. A missing
  // agent or a workspace mismatch stays hard regardless, since that is a genuine identity error,
  // not something the cockpit's show-expired hatch means to waive.
  const statusReachable = !!agent && (agent.status === 'active' || agent.status === 'idle')
  if (!agent || agent.workspaceId !== workspaceId || (!statusReachable && metadata.forceAssignment !== true)) {
    const active = deps.listActiveAgentInstances(workspaceId)
    const participantIds = agent && active.length > 0 ? readReplacementParticipantIds(deps.getAdapter(), workspaceId, assignedAgentId) : []
    const successor = active.find((candidate) => participantIds.includes(candidate.id))
    if (!successor) {
      throw new Error(
        `Assigned agent is not active/idle in workspace: ${assignedAgentId}. ` +
        `Re-register the agent or re-assign the task to an active/idle agent id.`
      )
    }
    if (successor.metadata?.paused === true && metadata.forceAssignment !== true) {
      throw new Error(`Assigned agent ${successor.id} (warm-start successor of ${assignedAgentId}) is paused.`)
    }
    if (readWorkspaceFamilyPause(workspace, successor.family) && metadata.forceAssignment !== true) {
      throw new Error(`Assigned agent family ${successor.family} is paused.`)
    }
    const requiredRoles = normalizeStringArray(metadata.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    const isSuccessorLead = successor.roles.includes('lead')
    const successorSatisfies = agentSatisfiesRequiredRoles(successor.roles, requiredRoles as AgentRole[])
    if (requiredRoles.length > 0 && !successorSatisfies && !isSuccessorLead) {
      throw new Error(
        `Warm-start successor ${successor.id} (roles: ${successor.roles.join(', ') || 'none'}) does not satisfy requiredRoles: ${requiredRoles.join(', ')}`
      )
    }
    return
  }
  if (agent.metadata?.paused === true && metadata.forceAssignment !== true) {
    throw new Error(`Assigned agent ${assignedAgentId} is paused.`)
  }
  if (readWorkspaceFamilyPause(workspace, agent.family) && metadata.forceAssignment !== true) {
    throw new Error(`Assigned agent family ${agent.family} is paused.`)
  }
  const requiredRoles = normalizeStringArray(metadata.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))

  const isLead = agent.roles.includes('lead')

  const hasRequiredRole = agentSatisfiesRequiredRoles(agent.roles, requiredRoles as AgentRole[])
  if (requiredRoles.length > 0 && !hasRequiredRole && !isLead) {
    throw new Error(
      `Assigned agent ${assignedAgentId} (roles: ${agent.roles.join(', ') || 'none'}) does not satisfy requiredRoles: ${requiredRoles.join(', ')}`
    )
  }
}

export async function validateTaskAssignmentAsync(
  deps: TaskActorGuardsDeps,
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus
): Promise<void> {
  if (deps.getAdapter().engine === 'sqlite') {
    validateTaskAssignment(deps, metadata, status)
    return
  }
  if (status === 'draft') return
  if (!metadata) return
  const workspaceId = readStringValue(metadata.workspaceId)
  const assignedAgentId = readStringValue(metadata.assignedAgentId)
  if (!workspaceId || !assignedAgentId) return
  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  const agent = await deps.getAgentInstanceByIdAsync(assignedAgentId)
  const statusReachable = !!agent && (agent.status === 'active' || agent.status === 'idle')
  if (!agent || agent.workspaceId !== workspaceId || (!statusReachable && metadata.forceAssignment !== true)) {
    const active = await deps.listActiveAgentInstancesAsync(workspaceId)
    const participantIds = agent && active.length > 0 ? await readReplacementParticipantIdsAsync(deps.getAdapter(), workspaceId, assignedAgentId) : []
    const successor = active.find((candidate) => participantIds.includes(candidate.id))
    if (!successor) {
      throw new Error(
        `Assigned agent is not active/idle in workspace: ${assignedAgentId}. ` +
        `Re-register the agent or re-assign the task to an active/idle agent id.`
      )
    }
    if (successor.metadata?.paused === true && metadata.forceAssignment !== true) {
      throw new Error(`Assigned agent ${successor.id} (warm-start successor of ${assignedAgentId}) is paused.`)
    }
    if (readWorkspaceFamilyPause(workspace, successor.family) && metadata.forceAssignment !== true) {
      throw new Error(`Assigned agent family ${successor.family} is paused.`)
    }
    const requiredRoles = normalizeStringArray(metadata.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    const isSuccessorLead = successor.roles.includes('lead')
    const successorSatisfies = agentSatisfiesRequiredRoles(successor.roles, requiredRoles as AgentRole[])
    if (requiredRoles.length > 0 && !successorSatisfies && !isSuccessorLead) {
      throw new Error(
        `Warm-start successor ${successor.id} (roles: ${successor.roles.join(', ') || 'none'}) does not satisfy requiredRoles: ${requiredRoles.join(', ')}`
      )
    }
    return
  }
  if (agent.metadata?.paused === true && metadata.forceAssignment !== true) {
    throw new Error(`Assigned agent ${assignedAgentId} is paused.`)
  }
  if (readWorkspaceFamilyPause(workspace, agent.family) && metadata.forceAssignment !== true) {
    throw new Error(`Assigned agent family ${agent.family} is paused.`)
  }
  const requiredRoles = normalizeStringArray(metadata.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
  const isLead = agent.roles.includes('lead')

  const hasRequiredRole = agentSatisfiesRequiredRoles(agent.roles, requiredRoles as AgentRole[])
  if (requiredRoles.length > 0 && !hasRequiredRole && !isLead) {
    throw new Error(
      `Assigned agent ${assignedAgentId} (roles: ${agent.roles.join(', ') || 'none'}) does not satisfy requiredRoles: ${requiredRoles.join(', ')}`
    )
  }
}

export function getLatestStatusChangeActor(
  deps: TaskActorGuardsDeps,
  taskId: string,
  targetStatus: TaskStatus
): string | null {
  const row = deps.db
    .prepare(
      `
      SELECT actor_agent_id
      FROM task_events
      WHERE task_id = ?
        AND event_type = 'task_updated'
        AND json_extract(payload_json, '$.status.to') = ?
      ORDER BY created_at DESC
      LIMIT 1
      `
    )
    .get(taskId, targetStatus) as { actor_agent_id: string | null } | undefined

  return row?.actor_agent_id || null
}

export async function getLatestStatusChangeActorAsync(
  deps: TaskActorGuardsDeps,
  taskId: string,
  targetStatus: TaskStatus
): Promise<string | null> {
  if (deps.getAdapter().engine === 'sqlite') {
    return getLatestStatusChangeActor(deps, taskId, targetStatus)
  }
  const pool = deps.getAdapter().requirePostgres()
  const result = await pool.query<{ actorAgentId: string | null }>(
    `
    SELECT actor_agent_id as "actorAgentId"
    FROM task_events
    WHERE task_id = $1
      AND event_type = 'task_updated'
      AND (payload_json::jsonb -> 'status' ->> 'to') = $2
    ORDER BY created_at DESC
    LIMIT 1
    `,
    [taskId, targetStatus]
  )
  return result.rows[0]?.actorAgentId || null
}

export function withSingleAgentSodRelaxationMetadata(
  deps: TaskActorGuardsDeps,
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus,
  actorAgentId?: string,
  actor?: AgentInstanceRecord | null
): Record<string, unknown> | undefined {
  if (!metadata || !actorAgentId || !actor) return metadata
  if (!deps.isReviewOrQaActorStatus(status)) return metadata
  if (!deps.agentCoversStatusRole(actor, status)) return metadata
  if (allowsSodRelaxation(metadata)) {
    return markSodRelaxationMetadata(deps, metadata, 'explicit_solo_workflow')
  }
  const workspaceId = readStringValue(metadata.workspaceId)
  if (!workspaceId || actor.workspaceId !== workspaceId) return metadata
  if (!isOnlyUsableAgentInWorkspace(deps, workspaceId, actorAgentId)) return metadata
  return markSodRelaxationMetadata(deps, metadata, 'single_active_agent')
}

export async function withSingleAgentSodRelaxationMetadataAsync(
  deps: TaskActorGuardsDeps,
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus,
  actorAgentId?: string,
  actor?: AgentInstanceRecord | null
): Promise<Record<string, unknown> | undefined> {
  if (!metadata || !actorAgentId || !actor) return metadata
  if (!deps.isReviewOrQaActorStatus(status)) return metadata
  if (!deps.agentCoversStatusRole(actor, status)) return metadata
  if (allowsSodRelaxation(metadata)) {
    return markSodRelaxationMetadata(deps, metadata, 'explicit_solo_workflow')
  }
  if (currentCorePrincipal()) return metadata
  const workspaceId = readStringValue(metadata.workspaceId)
  if (!workspaceId || actor.workspaceId !== workspaceId) return metadata
  if (!(await isOnlyUsableAgentInWorkspaceAsync(deps, workspaceId, actorAgentId))) return metadata
  return markSodRelaxationMetadata(deps, metadata, 'single_active_agent')
}

export function markSodRelaxationMetadata(
  deps: TaskActorGuardsDeps,
  metadata: Record<string, unknown>,
  reason: 'explicit_solo_workflow' | 'single_active_agent'
): Record<string, unknown> {
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? { ...(metadata.routing as Record<string, unknown>) }
    : {}
  if (routing.allowSodRelaxation === true && readStringValue(routing.sodRelaxationReason)) {
    return metadata
  }
  routing.allowSodRelaxation = true
  routing.sodRelaxationReason = readStringValue(routing.sodRelaxationReason) || reason
  routing.sodRelaxationRecordedAt = readStringValue(routing.sodRelaxationRecordedAt) || new Date().toISOString()
  return { ...metadata, routing }
}

export function isOnlyUsableAgentInWorkspace(
  deps: TaskActorGuardsDeps,
  workspaceId: string,
  actorAgentId: string
): boolean {
  const rows = deps.db.prepare(
    `
    SELECT ai.id,
           ai.updated_at as agentUpdatedAt,
           s.pid as sessionPid,
           COALESCE(s.last_heartbeat_at, s.updated_at, ai.updated_at) as sessionUpdatedAt,
           CASE WHEN tb.id IS NOT NULL THEN 1 ELSE 0 END as hasLiveTerminalBinding
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id AND s.status = 'active'
    LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id AND tb.workspace_id = ai.workspace_id AND tb.status = 'live'
    WHERE ai.workspace_id = ? AND ai.status = 'active'
    `
  ).all(workspaceId) as Array<{
    id: string
    agentUpdatedAt: string | null
    sessionPid: number | null
    sessionUpdatedAt: string | null
    hasLiveTerminalBinding: number | null
  }>
  if (rows.length === 1) return rows[0]?.id === actorAgentId
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const usableRows = rows.filter((row) => computeAgentIsLive({
    sessionPid: row.sessionPid,
    sessionUpdatedAt: row.sessionUpdatedAt || row.agentUpdatedAt,
    agentUpdatedAt: row.agentUpdatedAt,
    hasLiveTerminalBinding: row.hasLiveTerminalBinding === 1,
    ttlMs
  }))
  return usableRows.length === 1 && usableRows[0]?.id === actorAgentId
}

export async function isOnlyUsableAgentInWorkspaceAsync(
  deps: TaskActorGuardsDeps,
  workspaceId: string,
  actorAgentId: string
): Promise<boolean> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    return isOnlyUsableAgentInWorkspace(deps, workspaceId, actorAgentId)
  }
  const result = await adapter.requirePostgres().query<{
    id: string
    agentUpdatedAt: string | null
    sessionPid: number | null
    sessionUpdatedAt: string | null
    hasLiveTerminalBinding: string | number | null
  }>(
    `
    SELECT ai.id,
           to_char(ai.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "agentUpdatedAt",
           s.pid as "sessionPid",
           to_char(COALESCE(s.last_heartbeat_at, s.updated_at, ai.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "sessionUpdatedAt",
           CASE WHEN tb.id IS NOT NULL THEN 1 ELSE 0 END as "hasLiveTerminalBinding"
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id AND s.status = 'active'
    LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id AND tb.workspace_id = ai.workspace_id AND tb.status = 'live'
    WHERE ai.workspace_id = $1 AND ai.status = 'active'
    `,
    [workspaceId]
  )
  if (result.rows.length === 1) return result.rows[0]?.id === actorAgentId
  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const usableRows = result.rows.filter((row) => computeAgentIsLive({
    sessionPid: typeof row.sessionPid === 'number' ? row.sessionPid : Number(row.sessionPid || 0),
    sessionUpdatedAt: row.sessionUpdatedAt || row.agentUpdatedAt,
    agentUpdatedAt: row.agentUpdatedAt,
    hasLiveTerminalBinding: Number(row.hasLiveTerminalBinding || 0) === 1,
    ttlMs
  }))
  return usableRows.length === 1 && usableRows[0]?.id === actorAgentId
}

export function isOnlyActiveAgentInWorkspace(
  deps: TaskActorGuardsDeps,
  workspaceId: string,
  actorAgentId: string
): boolean {
  const row = deps.db.prepare(
    `
    SELECT COUNT(*) as count,
           SUM(CASE WHEN id = ? THEN 1 ELSE 0 END) as actorCount
    FROM agent_instances
    WHERE workspace_id = ? AND status = 'active'
    `
  ).get(actorAgentId, workspaceId) as { count: number; actorCount: number | null } | undefined
  return row?.count === 1 && Number(row.actorCount || 0) === 1
}

export async function isOnlyActiveAgentInWorkspaceAsync(
  deps: TaskActorGuardsDeps,
  workspaceId: string,
  actorAgentId: string
): Promise<boolean> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    return isOnlyActiveAgentInWorkspace(deps, workspaceId, actorAgentId)
  }
  const result = await adapter.requirePostgres().query<{ count: string | number; actorCount: string | number | null }>(
    `
    SELECT COUNT(*) as count,
           SUM(CASE WHEN id = $1 THEN 1 ELSE 0 END) as "actorCount"
    FROM agent_instances
    WHERE workspace_id = $2 AND status = 'active'
    `,
    [actorAgentId, workspaceId]
  )
  const row = result.rows[0]
  return Number(row?.count || 0) === 1 && Number(row?.actorCount || 0) === 1
}

export function assertMcpActorMatchesRuntimeSessionOccupant(
  deps: TaskActorGuardsDeps,
  workspaceId: string,
  actorAgentId: string,
  operation: string
): void {
  if (!deps.currentMcpRuntimeSessionId()) return
  // Scope the occupancy check to the ACTOR's own runtime session, not the transport-bound
  // one. The transport-bound session can legitimately belong to another agent (a transport
  // keeps the session it registered on after its pane adopts a different identity), so
  // checking the transport session's occupant false-refuses live peer writes (task 717fe90d).
  // A genuinely stale/recovered identity is still refused: its own session's occupant pointer
  // (runtime_sessions.agentId, refreshed on every re-register) names its successor.
  // Do NOT additionally count raw status='active' agent rows for the session — stale
  // duplicates (dead resumes/reclaims) accumulate there and cannot be distinguished from
  // the real occupant (c6398b31); counting them blocks the legitimate occupant's writes.
  const actorSessionId = readStringValue(deps.getAgentInstanceById(actorAgentId)?.sessionId)
  if (!actorSessionId) return
  const runtimeSession = deps.getRuntimeSessionById(actorSessionId)
  if (!runtimeSession) return
  if (runtimeSession.workspaceId && runtimeSession.workspaceId !== workspaceId) {
    throw new Error(deps.formatMcpActorIdentityConflict({
      operation,
      workspaceId,
      actorAgentId,
      runtimeSessionId: actorSessionId,
      occupantAgentId: runtimeSession.agentId,
      detail: `Session workspace is ${runtimeSession.workspaceId}.`
    }))
  }
  if (runtimeSession.agentId && runtimeSession.agentId !== actorAgentId) {
    throw new Error(deps.formatMcpActorIdentityConflict({
      operation,
      workspaceId,
      actorAgentId,
      runtimeSessionId: actorSessionId,
      occupantAgentId: runtimeSession.agentId
    }))
  }
}

export async function assertMcpActorMatchesRuntimeSessionOccupantAsync(
  deps: TaskActorGuardsDeps,
  workspaceId: string,
  actorAgentId: string,
  operation: string
): Promise<void> {
  if (deps.getAdapter().engine === 'sqlite') {
    assertMcpActorMatchesRuntimeSessionOccupant(deps, workspaceId, actorAgentId, operation)
    return
  }
  if (!deps.currentMcpRuntimeSessionId()) return
  // See sync variant: scope occupancy to the ACTOR's own runtime session (task 717fe90d)
  // and trust the single-occupant pointer (runtime_sessions.agentId).
  const actorAgent = await deps.getAgentInstanceByIdAsync(actorAgentId)
  const actorSessionId = readStringValue(actorAgent?.sessionId)
  if (!actorSessionId) return
  const runtimeSession = await deps.getRuntimeSessionByIdAsync(actorSessionId)
  if (!runtimeSession) return
  if (runtimeSession.workspaceId && runtimeSession.workspaceId !== workspaceId) {
    throw new Error(deps.formatMcpActorIdentityConflict({
      operation,
      workspaceId,
      actorAgentId,
      runtimeSessionId: actorSessionId,
      occupantAgentId: runtimeSession.agentId,
      detail: `Session workspace is ${runtimeSession.workspaceId}.`
    }))
  }
  if (runtimeSession.agentId && runtimeSession.agentId !== actorAgentId) {
    throw new Error(deps.formatMcpActorIdentityConflict({
      operation,
      workspaceId,
      actorAgentId,
      runtimeSessionId: actorSessionId,
      occupantAgentId: runtimeSession.agentId
    }))
  }
}

export function validateQaResultActor(
  deps: TaskActorGuardsDeps,
  workspaceId: string,
  taskId: string,
  agentId: string
): void {
  assertMcpActorMatchesRuntimeSessionOccupant(deps, workspaceId, agentId, `qa_result_add ${taskId}`)
  const actor = deps.getAgentInstanceById(agentId)
  if (!actor || actor.workspaceId !== workspaceId || actor.status !== 'active') throw new Error('QA result actor is not active in workspace')
  const task = deps.getAdapter().requireSqlite().prepare('SELECT metadata_json AS metadata FROM tasks WHERE id = ?').get(taskId) as { metadata: string | null } | undefined
  validateTaskExecutionActor(deps, task?.metadata ? JSON.parse(task.metadata) : undefined, 'qa_in_progress', taskId, agentId)
}

export async function validateQaResultActorAsync(
  deps: TaskActorGuardsDeps,
  workspaceId: string,
  taskId: string,
  agentId: string
): Promise<void> {
  if (deps.getAdapter().engine === 'sqlite') return validateQaResultActor(deps, workspaceId, taskId, agentId)
  await assertMcpActorMatchesRuntimeSessionOccupantAsync(deps, workspaceId, agentId, `qa_result_add ${taskId}`)
  const actor = await deps.getAgentInstanceByIdAsync(agentId)
  if (!actor || actor.workspaceId !== workspaceId || actor.status !== 'active') throw new Error('QA result actor is not active in workspace')
  const task = (await deps.getAdapter().requirePostgres().query('SELECT metadata_json AS metadata FROM tasks WHERE id = $1', [taskId])).rows[0]
  await validateTaskExecutionActorAsync(deps, task?.metadata ? JSON.parse(task.metadata) : undefined, 'qa_in_progress', taskId, agentId)
}

// The repository a close is verified in is a workspace path; evidence.repo only selects among
// them, so a caller cannot point the check at a repository of its own (finding 3132f98a).
export function deliveryRepoPath(metadata: Record<string, unknown> | undefined, workspace: WorkspaceRecord | null): string | undefined {
  const real = (path: string): string | undefined => {
    try {
      return existsSync(path) ? realpathSync(path) : undefined
    } catch {
      return undefined
    }
  }
  const workspacePaths = (workspace?.paths || []).map(real).filter((path): path is string => Boolean(path))
  const evidence = metadata?.evidence && typeof metadata.evidence === 'object' && !Array.isArray(metadata.evidence)
    ? metadata.evidence as Record<string, unknown>
    : {}
  const requested = readStringValue(evidence.repo)
  if (!requested) return workspacePaths[0]
  const resolved = real(requested)
  return resolved && workspacePaths.includes(resolved) ? resolved : undefined
}

/**
 * A coordination container (summary task) that reached tested through QA has no leaf acceptance
 * snapshot: delivery-guards deliberately records acceptedCandidate (the QA PASS snapshot) only for
 * leaves, while review may still stamp reviewedCandidate. Its lead close is therefore checked against
 * container facts, not the leaf integration receipt. The summary flag must already be stored, so the
 * closing write cannot relabel a leaf, and a task QA accepted as a leaf (it carries acceptedCandidate)
 * keeps the leaf receipt rule. Closing the container closes nothing else: each Git leaf keeps its own
 * receipt requirement.
 */
export function isSummaryContainerClose(currentMetadata: Record<string, unknown> | undefined): boolean {
  return isSummaryTaskMetadata(currentMetadata) && currentMetadata?.acceptedCandidate === undefined
}

/**
 * The container's own QA must have passed in the current round: the latest result recorded since its
 * latest move into ready_for_qa, the same round rule leaf QA PASS uses. An older PASS does not answer
 * a newer round, and a later FAIL supersedes it.
 */
export function summaryContainerCloseProblems(roundResult: RoundQaResult | null): string[] {
  if (!roundResult) return ['no QA result is recorded in the current QA round of this coordination task']
  return roundResult.outcome === 'pass' ? [] : [`the current QA round of this coordination task ended ${roundResult.outcome}, not PASS`]
}

function assertDeliveryReceiptAllowsClose(taskId: string, problems: string[]): void {
  if (problems.length === 0) return
  throw new Error(`Task ${taskId} cannot close tested -> done without a valid delivery receipt: ${problems.join('; ')}.`)
}

/**
 * Delivery completion policy (task f83b1e7b). QA PASS on Git-delivered work moves a task to
 * `tested`; only the lead closes `tested` work as `done`, after serial integration. `done`
 * straight from QA is reserved for an explicit non-Git completion policy, and an unknown policy
 * fails honestly instead of being treated as shipped. Summary tasks keep their existing close path.
 */
export function classifyDeliveryCompletionTransition(input: {
  metadata: Record<string, unknown> | undefined
  status: TaskStatus
  previousStatus?: TaskStatus
  isLead: boolean
  actorDisplayName: string
  taskId: string
}): 'lead_close' | 'qa_pass' | 'other' {
  const { metadata, status, previousStatus, isLead, actorDisplayName, taskId } = input
  if (previousStatus === status) return 'other'
  if (status === 'done' && previousStatus === 'tested') {
    if (!isLead) {
      throw new Error(`Agent ${actorDisplayName} cannot close tested task ${taskId}: the lead owns the final done after serial integration.`)
    }
    return 'lead_close'
  }
  if (isSummaryTaskMetadata(metadata)) return 'other'
  const policy = readStringValue(metadata?.completionPolicy)
  const evidence = metadata?.evidence && typeof metadata.evidence === 'object' && !Array.isArray(metadata.evidence)
    ? metadata.evidence as Record<string, unknown>
    : {}
  if (status === 'done' && previousStatus === 'qa_in_progress') {
    if (policy !== 'non_git') {
      throw new Error(`Task ${taskId} cannot move from qa_in_progress to done: Git-delivered work moves to tested on QA PASS. Only metadata.completionPolicy 'non_git' (with nonGitResultRef) closes at done.`)
    }
    return 'qa_pass'
  }
  if (status === 'tested') {
    if (policy === 'non_git') {
      throw new Error(`Task ${taskId} has completionPolicy 'non_git': its QA PASS closes at done, not tested.`)
    }
    if (policy !== 'git' && !readStringValue(evidence.commit)) {
      throw new Error(`Task ${taskId} has no completion policy and no evidence.commit: set metadata.completionPolicy to 'git' (with evidence.commit) or 'non_git' (with nonGitResultRef) before the QA PASS transition.`)
    }
    return 'qa_pass'
  }
  return 'other'
}

// QA PASS on Git work lands at tested, so lineage independence treats that write as the QA stage;
// the lead's tested -> done close and tested -> tested lane writes are integration, not QA.
function replacementIndependenceStage(status: TaskStatus, previousStatus: TaskStatus | undefined): TaskStatus {
  if (status === 'ready_for_qa' || status === 'changes_required') return 'review_in_progress'
  // blocked -> tested is the QA addendum of a candidate held straight from qa_failed (task 716c7a77).
  if (status === 'tested') return previousStatus === 'qa_in_progress' || previousStatus === 'qa_failed' || previousStatus === 'blocked' ? 'qa_in_progress' : status
  if (status === 'done' && previousStatus === 'tested') return previousStatus
  return status
}

/**
 * A write that keeps a task in changes_required, by the fix owner it is already assigned to, records
 * rework evidence: it neither approves nor rejects a review, so the review stage's role and lineage
 * guards do not apply. Ownership is read from the stored task, never from the incoming write
 * (task b2fb1383).
 */
function isAssignedReworkWrite(
  status: TaskStatus,
  previousStatus: TaskStatus | undefined,
  currentMetadata: Record<string, unknown> | undefined,
  actorAgentId: string
): boolean {
  return status === 'changes_required' && previousStatus === 'changes_required' &&
    readStringValue(currentMetadata?.assignedAgentId) === actorAgentId
}

export function validateTaskExecutionActor(
  deps: TaskActorGuardsDeps,
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus,
  taskId: string,
  actorAgentId?: string,
  previousStatus?: TaskStatus,
  currentMetadata?: Record<string, unknown>,
  administrativeExceptionWrite = false
): void {
  const workspaceId = readStringValue(metadata?.workspaceId)
  if (!workspaceId) return

  const trackedStatuses: TaskStatus[] = [
    'in_progress',
    'ready_for_review',
    'review_in_progress',
    'ready_for_qa',
    'qa_in_progress',
    'changes_required',
    'tested',
    'done',
    'qa_failed'
  ]
  if (!trackedStatuses.includes(status)) return

  if (!actorAgentId) {
    throw new Error(`actorAgentId is required for task transition to ${status}: ${taskId}`)
  }
  const actor = deps.getAgentInstanceById(actorAgentId)
  if (!actor || actor.workspaceId !== workspaceId || actor.status !== 'active') {
    throw new Error(`Actor agent is not active in workspace: ${actorAgentId}`)
  }
  assertMcpActorMatchesRuntimeSessionOccupant(deps, workspaceId, actorAgentId, `task_update ${taskId} -> ${status}`)
  // Administrative authorization is not execution. Identity and active workspace membership were checked above.
  if (administrativeExceptionWrite && previousStatus === status && actor.roles.includes('lead') && deps.getWorkspaceById(workspaceId)?.leadAgentId === actor.id) return
  if (isAssignedReworkWrite(status, previousStatus, currentMetadata, actorAgentId)) return

  const independentStage = replacementIndependenceStage(status, previousStatus)
  if (['review_in_progress', 'qa_in_progress', 'done', 'qa_failed'].includes(independentStage)) {
    assertReplacementStageIndependence(deps.getAdapter(), workspaceId, actorAgentId, taskId, metadata, independentStage)
  }

  const isLead = actor.roles.includes('lead')
  if (status === 'tested' && previousStatus === 'tested') {
    assertIntegrationOwnerWrite(metadata, { id: actorAgentId, roles: actor.roles, isLead, displayName: actor.displayName }, taskId)
    return
  }
  // Delivery completion (task f83b1e7b): the lead closes tested work; QA's own checks below do not
  // apply to that integration closure, and QA PASS must respect the task's completion policy.
  if (classifyDeliveryCompletionTransition({ metadata, status, previousStatus, isLead, actorDisplayName: actor.displayName, taskId }) === 'lead_close') {
    if (isSummaryContainerClose(currentMetadata)) {
      assertDeliveryReceiptAllowsClose(taskId, summaryContainerCloseProblems(roundQaResultSqlite(deps.getAdapter().requireSqlite(), taskId)))
      return
    }
    const workspace = deps.getWorkspaceById(workspaceId)
    assertDeliveryReceiptAllowsClose(taskId, deliveryReceiptProblems({
      metadata,
      repoPath: deliveryRepoPath(metadata, workspace),
      closingLeadId: actorAgentId,
      retainedSource: { taskId, sourceMetadata: currentMetadata, workspace, legacyBaseDir: deps.options.agentWorktree?.baseDir,
        coResidentSources: involvesRetainedCleanup(metadata) ? loadCoResidentSourcesSqlite(deps.getAdapter().requireSqlite(), taskId) : undefined },
      qaResultIsPass: (qaResultId) => {
        const row = deps.getAdapter().requireSqlite().prepare('SELECT outcome, task_id AS taskId FROM qa_results WHERE id = ?').get(qaResultId) as { outcome?: string; taskId?: string } | undefined
        return row?.outcome === 'pass' && row.taskId === taskId
      }
    }))
    return
  }
  const exceptionStatus = previousStatus === 'review_in_progress' && ['ready_for_qa', 'changes_required'].includes(status) ? previousStatus : status
  const allowSodRelaxation = allowsSodRelaxation(metadata) || Boolean(sodExceptionFor(metadata, exceptionStatus, actorAgentId))
  const sodViolation = violatesStageSeparationOfDuties(metadata, status, actorAgentId)
  const throwSodViolation = (violation = sodViolation): void => {
    if (violation === 'implementer_review' && !isLead) {
      throw new Error(`Agent ${actor.displayName} cannot review their own implementation for task ${taskId}. Distinct reviewer is required.`)
    }
    if (violation === 'qa_review') {
      throw new Error(`Agent ${actor.displayName} ran QA on task ${taskId} and cannot review its correction. Distinct reviewer is required.`)
    }
    if (violation === 'failed_review_rereview') {
      throw new Error(`Agent ${actor.displayName} reviewed the version of task ${taskId} that failed QA and cannot review its correction. Distinct reviewer is required.`)
    }
    if (violation === 'implementer_qa') {
      throw new Error(`Agent ${actor.displayName} cannot perform QA on their own implementation for task ${taskId}. Distinct QA participation is required.`)
    }
    if (violation === 'reviewer_qa' && !isLead) {
      throw new Error(`Agent ${actor.displayName} cannot self-QA a review they performed for task ${taskId}. Distinct QA participation is required.`)
    }
    if (sodViolation === 'source_actor_review') {
      throw new Error(`Agent ${actor.displayName} cannot review integration task ${taskId} because they implemented or reviewed a source task. Distinct reviewer is required.`)
    }
    if (sodViolation === 'source_actor_qa') {
      throw new Error(`Agent ${actor.displayName} cannot perform QA on integration task ${taskId} because they implemented or reviewed a source task. Distinct QA participation is required.`)
    }
  }
  // Completing a review claimed by someone else must not let an excluded agent approve the correction.
  const throwCorrectionReviewViolation = (): void => {
    const violation = violatesStageSeparationOfDuties(metadata, 'review_in_progress', actorAgentId)
    if (violation === 'qa_review' || violation === 'failed_review_rereview') throwSodViolation(violation)
  }

  // Role-based transition guards
  if (status === 'in_progress') {
    const assignedAgentId = readStringValue(metadata?.assignedAgentId)
    if (assignedAgentId && assignedAgentId !== actorAgentId && !isLead) {
      const assignedAgent = deps.getAgentInstanceById(assignedAgentId)
      if (assignedAgent && assignedAgent.status === 'active') {
        const session = assignedAgent.sessionId ? deps.getSessionById(assignedAgent.sessionId) : null
        const isAlive = session && !isStaleTimestamp(session.updatedAt)
        if (isAlive) {
          throw new Error(`Task ${taskId} is assigned to ${assignedAgentId}, not ${actorAgentId}`)
        }
      }
    }
    const requiredRoles = normalizeStringArray(metadata?.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    if (requiredRoles.length > 0 && !agentSatisfiesRequiredRoles(actor.roles, requiredRoles) && !isLead) {
      throw new Error(`Agent ${actor.displayName} does not satisfy requiredRoles for task ${taskId}: ${requiredRoles.join(', ')}`)
    }
  } else if (status === 'review_in_progress' || status === 'ready_for_qa' || status === 'changes_required') {
    if (!roleSatisfies('reviewer', actor.roles) && !isLead) {
      throw new Error(`Agent ${actor.displayName} requires 'reviewer' or 'lead' role to move task ${taskId} to ${status}.`)
    }
    if (status === 'review_in_progress' && previousStatus !== status) {
      throwSodViolation()
    }
    // Self-approval check for review
    if (status === 'ready_for_qa' && previousStatus !== status && !isLead && !allowSodRelaxation) {
      const routing = metadata?.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
        ? metadata.routing as Record<string, unknown>
        : {}
      const implementationActorId =
        readStringValue(metadata?.implementerAgentId) ||
        readStringValue(metadata?.lastImplementerAgentId) ||
        readStringValue(routing.implementationAssignedAgentId) ||
        getLatestStatusChangeActor(deps, taskId, 'ready_for_review')
      if (implementationActorId === actorAgentId) {
        throw new Error(`Agent ${actor.displayName} cannot self-approve their own work for task ${taskId}. Distinct reviewer is required.`)
      }
    }
    if (status === 'ready_for_qa' && previousStatus === 'review_in_progress') {
      throwCorrectionReviewViolation()
    }
  } else if (status === 'qa_in_progress' || status === 'tested' || status === 'done' || status === 'qa_failed') {
    if (!roleSatisfies('qa', actor.roles) && !isLead) {
      throw new Error(`Agent ${actor.displayName} requires 'qa' or 'lead' role to move task ${taskId} to ${status}.`)
    }
    if ((status === 'qa_in_progress' || status === 'tested' || status === 'done') && previousStatus !== status) {
      throwSodViolation()
    }
    const routing = metadata?.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
      ? metadata.routing as Record<string, unknown>
      : {}
    const implementationActorId =
      readStringValue(metadata?.implementerAgentId) ||
      readStringValue(metadata?.lastImplementerAgentId) ||
      readStringValue(routing.implementationAssignedAgentId)
    // Implementer-self-QA is rejected even for lead: a lead who implemented the
    // fix must hand QA to a distinct agent instead of self-passing the release gate.
    if ((status === 'qa_in_progress' || status === 'tested' || status === 'done') && previousStatus !== status && implementationActorId === actorAgentId && !allowSodRelaxation && !isSummaryTaskMetadata(metadata)) {
      throw new Error(`Agent ${actor.displayName} cannot perform QA on their own implementation for task ${taskId}. Distinct QA participation is required.`)
    }
    // Self-approval check for QA. Prefer durable reviewer attribution over
    // status history because recovery walkbacks can write ready_for_qa as a
    // control-plane repair without being the substantive reviewer.
    if ((status === 'done' || status === 'tested') && previousStatus !== status && !isLead && !allowSodRelaxation && !isSummaryTaskMetadata(metadata)) {
      const reviewerActorId =
        readStringValue(metadata?.lastReviewerAgentId) ||
        getLatestStatusChangeActor(deps, taskId, 'ready_for_qa')
      if (reviewerActorId === actorAgentId) {
        throw new Error(`Agent ${actor.displayName} cannot self-QA a review they performed for task ${taskId}. Distinct QA participation is required.`)
      }
    }
  }
}

export async function validateTaskExecutionActorAsync(
  deps: TaskActorGuardsDeps,
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus,
  taskId: string,
  actorAgentId?: string,
  previousStatus?: TaskStatus,
  currentMetadata?: Record<string, unknown>,
  administrativeExceptionWrite = false
): Promise<void> {
  if (deps.getAdapter().engine === 'sqlite') {
    validateTaskExecutionActor(deps, metadata, status, taskId, actorAgentId, previousStatus, currentMetadata, administrativeExceptionWrite)
    return
  }
  const workspaceId = readStringValue(metadata?.workspaceId)
  if (!workspaceId) return

  const trackedStatuses: TaskStatus[] = [
    'in_progress',
    'ready_for_review',
    'review_in_progress',
    'ready_for_qa',
    'qa_in_progress',
    'changes_required',
    'tested',
    'done',
    'qa_failed'
  ]
  if (!trackedStatuses.includes(status)) return

  if (!actorAgentId) {
    throw new Error(`actorAgentId is required for task transition to ${status}: ${taskId}`)
  }
  const actor = coreRequestActorView(await deps.getAgentInstanceByIdAsync(actorAgentId))
  if (!actor || actor.workspaceId !== workspaceId || actor.status !== 'active') {
    throw new Error(`Actor agent is not active in workspace: ${actorAgentId}`)
  }
  await assertMcpActorMatchesRuntimeSessionOccupantAsync(deps, workspaceId, actorAgentId, `task_update ${taskId} -> ${status}`)
  // Administrative authorization is not execution. Identity and active workspace membership were checked above.
  if (administrativeExceptionWrite && previousStatus === status && actor.roles.includes('lead') && (await deps.getWorkspaceByIdAsync(workspaceId))?.leadAgentId === actor.id) return
  if (isAssignedReworkWrite(status, previousStatus, currentMetadata, actorAgentId)) return

  const independentStage = replacementIndependenceStage(status, previousStatus)
  if (['review_in_progress', 'qa_in_progress', 'done', 'qa_failed'].includes(independentStage)) {
    await assertReplacementStageIndependenceAsync(deps.getAdapter(), workspaceId, actorAgentId, taskId, metadata, independentStage)
  }

  const isLead = actor.roles.includes('lead')
  if (status === 'tested' && previousStatus === 'tested') {
    assertIntegrationOwnerWrite(metadata, { id: actorAgentId, roles: actor.roles, isLead, displayName: actor.displayName }, taskId)
    return
  }
  // Delivery completion (task f83b1e7b): the lead closes tested work; QA's own checks below do not
  // apply to that integration closure, and QA PASS must respect the task's completion policy.
  if (classifyDeliveryCompletionTransition({ metadata, status, previousStatus, isLead, actorDisplayName: actor.displayName, taskId }) === 'lead_close') {
    if (isSummaryContainerClose(currentMetadata)) {
      assertDeliveryReceiptAllowsClose(taskId, summaryContainerCloseProblems(await roundQaResultPostgres(deps.getAdapter().requirePostgres(), taskId)))
      return
    }
    const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
    const qaRows = await deps.getAdapter().requirePostgres().query(
      'SELECT id, outcome, task_id AS "taskId" FROM qa_results WHERE task_id = $1', [taskId]
    )
    const passIds = new Set((qaRows.rows as Array<{ id: string; outcome: string }>).filter((row) => row.outcome === 'pass').map((row) => row.id))
    assertDeliveryReceiptAllowsClose(taskId, deliveryReceiptProblems({
      metadata,
      repoPath: deliveryRepoPath(metadata, workspace),
      closingLeadId: actorAgentId,
      retainedSource: { taskId, sourceMetadata: currentMetadata, workspace, legacyBaseDir: deps.options.agentWorktree?.baseDir,
        coResidentSources: involvesRetainedCleanup(metadata) ? await loadCoResidentSourcesPostgres(deps.getAdapter().requirePostgres(), taskId) : undefined },
      qaResultIsPass: (qaResultId) => passIds.has(qaResultId)
    }))
    return
  }
  const requiredRole = getRequiredRoleForTargetStatus(status)
  const exceptionStatus = previousStatus === 'review_in_progress' && ['ready_for_qa', 'changes_required'].includes(status) ? previousStatus : status
  const allowSodRelaxation = allowsSodRelaxation(metadata) || Boolean(sodExceptionFor(metadata, exceptionStatus, actorAgentId))
  const sodViolation = violatesStageSeparationOfDuties(metadata, status, actorAgentId)
  const throwSodViolation = (violation = sodViolation): void => {
    if (violation === 'implementer_review') {
      throw new Error(`Agent ${actor.displayName} cannot review their own implementation for task ${taskId}. Distinct reviewer is required.`)
    }
    if (violation === 'qa_review') {
      throw new Error(`Agent ${actor.displayName} ran QA on task ${taskId} and cannot review its correction. Distinct reviewer is required.`)
    }
    if (violation === 'failed_review_rereview') {
      throw new Error(`Agent ${actor.displayName} reviewed the version of task ${taskId} that failed QA and cannot review its correction. Distinct reviewer is required.`)
    }
    if (violation === 'implementer_qa') {
      throw new Error(`Agent ${actor.displayName} cannot perform QA on their own implementation for task ${taskId}. Distinct QA participation is required.`)
    }
    if (violation === 'reviewer_qa') {
      throw new Error(`Agent ${actor.displayName} cannot self-QA a review they performed for task ${taskId}. Distinct QA participation is required.`)
    }
    if (sodViolation === 'source_actor_review') {
      throw new Error(`Agent ${actor.displayName} cannot review integration task ${taskId} because they implemented or reviewed a source task. Distinct reviewer is required.`)
    }
    if (sodViolation === 'source_actor_qa') {
      throw new Error(`Agent ${actor.displayName} cannot perform QA on integration task ${taskId} because they implemented or reviewed a source task. Distinct QA participation is required.`)
    }
  }
  // Completing a review claimed by someone else must not let an excluded agent approve the correction.
  const throwCorrectionReviewViolation = (): void => {
    const violation = violatesStageSeparationOfDuties(metadata, 'review_in_progress', actorAgentId)
    if (violation === 'qa_review' || violation === 'failed_review_rereview') throwSodViolation(violation)
  }
  if (status === 'in_progress') {
    const assignedAgentId = readStringValue(metadata?.assignedAgentId)
    if (assignedAgentId && assignedAgentId !== actorAgentId && !isLead) {
      const assignedAgent = await deps.getAgentInstanceByIdAsync(assignedAgentId)
      if (assignedAgent && assignedAgent.status === 'active') {
        const session = assignedAgent.sessionId ? await deps.getSessionByIdAsync(assignedAgent.sessionId) : null
        const isAlive = session && !isStaleTimestamp(session.updatedAt)
        if (isAlive) {
          throw new Error(`Task ${taskId} is assigned to ${assignedAgentId}, not ${actorAgentId}`)
        }
      }
    }
    const requiredRoles = normalizeStringArray(metadata?.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    if (requiredRoles.length > 0 && !agentSatisfiesRequiredRoles(actor.roles, requiredRoles) && !isLead) {
      throw new Error(`Agent ${actor.displayName} does not satisfy requiredRoles for task ${taskId}: ${requiredRoles.join(', ')}`)
    }
  } else if (requiredRole) {
    if (!roleSatisfies(requiredRole, actor.roles) && !isLead) {
      throw new Error(`Agent ${actor.displayName} requires '${requiredRole}' or 'lead' role to move task ${taskId} to ${status}.`)
    }
    if ((status === 'review_in_progress' || status === 'qa_in_progress' || status === 'tested' || status === 'done') && previousStatus !== status) {
      throwSodViolation()
    }
    if (status === 'ready_for_qa' && previousStatus !== status && !isLead && !allowSodRelaxation) {
      const routing = metadata?.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
        ? metadata.routing as Record<string, unknown>
        : {}
      const implementationActorId =
        readStringValue(metadata?.implementerAgentId) ||
        readStringValue(metadata?.lastImplementerAgentId) ||
        readStringValue(routing.implementationAssignedAgentId) ||
        await getLatestStatusChangeActorAsync(deps, taskId, 'ready_for_review')
      if (implementationActorId === actorAgentId) {
        throw new Error(`Agent ${actor.displayName} cannot self-approve their own work for task ${taskId}. Distinct reviewer is required.`)
      }
    }
    if (status === 'ready_for_qa' && previousStatus === 'review_in_progress') {
      throwCorrectionReviewViolation()
    }
    if ((status === 'done' || status === 'tested') && previousStatus !== status && !isLead && !allowSodRelaxation && !isSummaryTaskMetadata(metadata)) {
      const reviewerActorId =
        readStringValue(metadata?.lastReviewerAgentId) ||
        await getLatestStatusChangeActorAsync(deps, taskId, 'ready_for_qa')
      if (reviewerActorId === actorAgentId) {
        throw new Error(`Agent ${actor.displayName} cannot self-QA a review they performed for task ${taskId}. Distinct QA participation is required.`)
      }
    }
    // Implementer-self-QA is rejected even for lead: a lead who implemented the
    // fix must hand QA to a distinct agent instead of self-passing the release gate.
    if ((status === 'qa_in_progress' || status === 'tested' || status === 'done') && previousStatus !== status && !allowSodRelaxation && !isSummaryTaskMetadata(metadata)) {
      const routing = metadata?.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
        ? metadata.routing as Record<string, unknown>
        : {}
      const implementationActorId =
        readStringValue(metadata?.implementerAgentId) ||
        readStringValue(metadata?.lastImplementerAgentId) ||
        readStringValue(routing.implementationAssignedAgentId)
      if (implementationActorId === actorAgentId) {
        throw new Error(`Agent ${actor.displayName} cannot perform QA on their own implementation for task ${taskId}. Distinct QA participation is required.`)
      }
    }
  }
}

export function ensureTaskExecutabilityForStatus(
  deps: TaskActorGuardsDeps,
  metadata: Record<string, unknown> | undefined,
  status: TaskStatus,
  taskId: string
): void {
  if (status !== 'ready') return

  const requiredRoles = normalizeStringArray(metadata?.requiredRoles)
    .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
  const assignedAgentId = readStringValue(metadata?.assignedAgentId)
  const acceptanceCriteria = normalizeStringArray(metadata?.acceptanceCriteria)
  const testPlan = normalizeStringArray(metadata?.testPlan)

  if (acceptanceCriteria.length === 0) {
    throw new Error(`Task cannot move to ready without acceptanceCriteria: ${taskId}`)
  }
  if (testPlan.length === 0) {
    throw new Error(`Task cannot move to ready without testPlan: ${taskId}`)
  }

  const ownerAgent = readStringValue(metadata?.ownerAgent)
  if (requiredRoles.length === 0 && !assignedAgentId && !ownerAgent) {
    throw new Error(`Task cannot move to ready without ownerAgent, requiredRoles, or assignedAgentId: ${taskId}`)
  }
}
