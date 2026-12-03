import { AGENT_ROLES, agentSatisfiesRequiredRoles, type AgentRole } from '../agents.js'
import { dependencyBlocksSql } from './dependency-satisfaction.js'
import { readStringValue, normalizeStringArray, parseJsonObject, parseJsonArray } from './metadata-utils.js'
import { withNamespace } from './task-metadata-merge.js'
import {
  isActiveTaskStatus,
  normalizeStatusStageRoutingMetadata,
  remapStatusAfterAssignmentRecovery,
  repairStatusStageDrift
} from './task-stage-routing.js'
import { collectStageSodExcludedAgentIds } from './dispatcher/dispatch.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS } from './agent-liveness.js'
import type { RuntimeLogger } from '../runtime/logger.js'
import type { TaskStatus } from '../tasks/status.js'
import type { AgentInstanceRecord, AgentInstanceStatus } from './agents-service.js'

export const SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY = 'system:assignment-recovery'

export type StaleAgentRef = {
  id: string
  workspaceId: string
  family: string
}

export interface AssignmentRecoveryStoreDeps {
  /** Synchronous sqlite handle; accessed lazily — only the *Sqlite variants touch it. */
  db: any
  namespace: string
  runtimeLogger?: RuntimeLogger
  agentHeartbeatTtlMs?: number
  listActiveAgentInstances(workspaceId: string): AgentInstanceRecord[]
  insertTaskEvent(
    listId: string,
    taskId: string | undefined,
    eventType: string,
    actorAgent?: string,
    payload?: Record<string, unknown>,
    actorAgentId?: string
  ): void
  postChannelMessage(input: {
    topic: string
    message: string
    sender?: string
    metadata?: Record<string, unknown>
    workspaceId?: string
  }): Promise<void>
}

/**
 * Status transitions recorded on `task_events`, in the shape the dispatcher's
 * SoD helpers read. `metadata.execution` only keeps the last transition, so an
 * agent that failed QA two rounds ago is invisible without these rows.
 */
export type TaskTransitionEntry = {
  from?: string
  to?: string
  actorAgentId?: string
  actorFamily?: string
}

type TaskEventRow = {
  actorAgent: string | null
  actorAgentId: string | null
  payloadJson: string | null
}

const TASK_TRANSITION_HISTORY_COLUMNS =
  'actor_agent AS "actorAgent", actor_agent_id AS "actorAgentId", payload_json AS "payloadJson"'

function toTaskTransitionHistory(rows: TaskEventRow[]): TaskTransitionEntry[] {
  const entries: TaskTransitionEntry[] = []
  for (const row of rows) {
    const payload = parseJsonObject(row.payloadJson)
    const status = payload?.status && typeof payload.status === 'object' && !Array.isArray(payload.status)
      ? payload.status as Record<string, unknown>
      : undefined
    const to = readStringValue(status?.to)
    if (!to) continue
    entries.push({
      from: readStringValue(status?.from),
      to,
      actorAgentId: row.actorAgentId || undefined,
      actorFamily: row.actorAgent || undefined
    })
  }
  return entries
}

/**
 * Liveness guard for the recovery write itself. The roster read that opens a recovery pass is a
 * snapshot: an `agent_register` landing after it — and on the Postgres path there is an await
 * between the two — makes the assignee live again while this loop still believes it is gone.
 * Re-reading the roster does not close that window; only the write can. Each backend repeats its
 * own roster predicate here so the guard and the snapshot agree on what "live" means.
 */
const SQLITE_ASSIGNEE_STILL_DEAD_CLAUSE = `
      AND NOT EXISTS (
        SELECT 1
        FROM agent_instances ai
        LEFT JOIN sessions s ON s.id = ai.session_id AND s.status = 'active'
        LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id AND tb.status = 'live'
        WHERE ai.id = ? AND ai.workspace_id = ? AND ai.status = 'active'
          AND ( (s.id IS NOT NULL AND ((s.updated_at > ? AND ai.updated_at > ?) OR s.pid IS NOT NULL)) OR tb.id IS NOT NULL )
      )`

/**
 * The canonical Postgres roster predicate, from `listActiveAgentInstancesAsync`: an agent is live
 * when its active session is fresh or holds a pid, OR when it still holds a live terminal binding.
 * The binding half is expressed as EXISTS rather than the canonical LEFT JOIN so an agent with more
 * than one live binding cannot multiply rows in the snapshot that selects replacement candidates.
 * Both the snapshot and the guarded write build on this one string so they cannot drift apart: a
 * guard stricter than the snapshot would silently drop recoveries the pass had already decided on,
 * and a looser one would reopen the rebind window the guard exists to close.
 */
function postgresAgentIsLiveClause(thresholdPlaceholder: string): string {
  return `( (s.id IS NOT NULL AND ((s.updated_at > ${thresholdPlaceholder} AND ai.updated_at > ${thresholdPlaceholder}) OR s.pid IS NOT NULL))
        OR EXISTS (SELECT 1 FROM terminal_bindings tb WHERE tb.agent_id = ai.id AND tb.status = 'live') )`
}

const POSTGRES_ASSIGNEE_STILL_DEAD_CLAUSE = `
        AND NOT EXISTS (
          SELECT 1
          FROM agent_instances ai
          LEFT JOIN sessions s ON s.id = ai.session_id AND s.status = 'active'
          WHERE ai.id = $6 AND ai.workspace_id = $7 AND ai.status = 'active'
            AND ${postgresAgentIsLiveClause('$8')}
        )`

function readTaskTransitionHistorySqlite(deps: AssignmentRecoveryStoreDeps, taskId: string): TaskTransitionEntry[] {
  const rows = deps.db.prepare(`
    SELECT ${TASK_TRANSITION_HISTORY_COLUMNS}
    FROM task_events
    WHERE task_id = ?
    ORDER BY created_at ASC, id ASC
  `).all(taskId) as TaskEventRow[]
  return toTaskTransitionHistory(rows)
}

async function readTaskTransitionHistoryPostgres(pool: import('pg').Pool, taskId: string): Promise<TaskTransitionEntry[]> {
  const result = await pool.query<TaskEventRow>(
    `
    SELECT ${TASK_TRANSITION_HISTORY_COLUMNS}
    FROM task_events
    WHERE task_id = $1
    ORDER BY created_at ASC, id ASC
    `,
    [taskId]
  )
  return toTaskTransitionHistory(result.rows)
}

/**
 * Provenance for the no_work_evidence_after_assignment guard, stamped by both engines.
 *
 * `assignmentRecoveryMode` records whether the agent had actually claimed the work:
 * an active working status means claimed work was lost (`unassigned_to_stage_queue`),
 * a non-active status means the pin was never claimed (`unassigned_to_ready`) — a lead's
 * manual pin recovered off an idle-expired agent must not blacklist that agent (finding
 * a50d34d3: the guard's one documented escape was itself re-poisoning the guard).
 *
 * `assignmentRecoveredAt` is preserved on a repeat recovery of the same task from the
 * same agent: the restore-on-reclaim path re-pins recovered tasks, so an idle agent
 * cycling through expiry/reclaim would otherwise refresh the guard's ghost window on
 * every cycle and never age out of it.
 */
export function stampAssignmentRecoveryProvenance(
  nextMetadata: Record<string, unknown>,
  priorMetadata: Record<string, unknown>,
  fromStatus: TaskStatus,
  assignedAgentId: string,
  now: string
): void {
  const priorRecoveredFrom = readStringValue(priorMetadata.assignmentRecoveredFrom)
  const priorRecoveredAt = readStringValue(priorMetadata.assignmentRecoveredAt)
  nextMetadata.assignmentRecoveredAt =
    priorRecoveredFrom === assignedAgentId && priorRecoveredAt ? priorRecoveredAt : now
  nextMetadata.assignmentRecoveredFrom = assignedAgentId
  nextMetadata.assignmentRecoveryMode = isActiveTaskStatus(fromStatus)
    ? 'unassigned_to_stage_queue'
    : 'unassigned_to_ready'
}

function postAssignmentRecoverySodLeadAttention(
  deps: AssignmentRecoveryStoreDeps,
  workspaceId: string,
  taskId: string,
  taskTitle: string,
  detail: { fromAgentId: string; stageStatus: TaskStatus; excludedAgentIds: string[] }
): void {
  void deps.postChannelMessage({
    workspaceId,
    topic: `workspace/${workspaceId}/lead`,
    sender: 'codorq-integrity-guard',
    message: `Task "${taskTitle}" was left unassigned at ${detail.stageStatus}: every deterministic assignment-recovery target is separation-of-duties ineligible (${detail.excludedAgentIds.join(', ')}). Lead action required to route this stage.`,
    metadata: {
      event: 'assignment_recovery_sod_blocked',
      taskId,
      fromAgentId: detail.fromAgentId,
      stageStatus: detail.stageStatus,
      excludedAgentIds: detail.excludedAgentIds
    }
  })
}

export function recoverTasksFromStaleAssignmentsSqlite(
  deps: AssignmentRecoveryStoreDeps,
  workspaceId: string,
  staleAgents: StaleAgentRef[],
  now = new Date().toISOString(),
  rotateReplacementAgentId?: string
): number {
  if (staleAgents.length === 0) return 0
  const staleById = new Map(staleAgents.map((agent) => [agent.id, agent]))
  const listId = `${deps.namespace}::workspace-${workspaceId}`
  const activeAgents = deps.listActiveAgentInstances(workspaceId)
  const liveAgentIds = new Set(activeAgents.map((agent) => agent.id))
  const livenessThreshold = new Date(Date.now() - (deps.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS)).toISOString()
  const taskRows = deps.db.prepare(`
    SELECT id, title, status, updated_at as updatedAt, metadata_json as metadataJson
    FROM tasks
    WHERE list_id = ?
      AND status NOT IN ('done', 'cancelled')
  `).all(listId) as Array<{ id: string; title: string; status: TaskStatus; updatedAt: string; metadataJson: string | null }>

  let recovered = 0
  for (const task of taskRows) {
    const metadata = parseJsonObject(task.metadataJson) || {}
    const assignedAgentId = readStringValue(metadata.assignedAgentId)
    if (!assignedAgentId || !staleById.has(assignedAgentId)) continue
    // The caller decided this agent was gone before this pass started; an agent_register in the gap
    // makes it live again. Taking its tasks away then strips work from a running agent, so the
    // roster read at the top of this pass has the final say.
    if (liveAgentIds.has(assignedAgentId)) continue

    const stale = staleById.get(assignedAgentId)!
    const requiredRoles = normalizeStringArray(metadata.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    const nextStatus = remapStatusAfterAssignmentRecovery(task.status, true)
    const selection = selectDeterministicAssignmentRecoveryTarget(
      activeAgents,
      stale,
      metadata,
      requiredRoles,
      assignedAgentId,
      nextStatus,
      readTaskTransitionHistorySqlite(deps, task.id),
      rotateReplacementAgentId
    )
    const replacement = selection.target
    const sodBlocked = !replacement && selection.sodExcludedAgentIds.length > 0

    const nextMetadata = { ...metadata }
    // blockedReason is a property of the work, not of who is assigned to it: assignment
    // recovery must not erase why a task is blocked (task 92962d60). A blocked task that stays
    // blocked -- remapStatusAfterAssignmentRecovery leaves every non-active status unchanged --
    // must not lose the only recorded explanation for its own status.
    if (replacement) {
      nextMetadata.assignedAgentId = replacement.id
    } else {
      delete nextMetadata.assignedAgentId
    }
    stampAssignmentRecoveryProvenance(nextMetadata, metadata, task.status, assignedAgentId, now)
    if (replacement) nextMetadata.assignmentRecoveredTo = replacement.id
    else delete nextMetadata.assignmentRecoveredTo
    if (sodBlocked) {
      nextMetadata.assignmentRecoverySodBlocked = {
        at: now,
        stageStatus: nextStatus,
        excludedAgentIds: selection.sodExcludedAgentIds
      }
    } else {
      delete nextMetadata.assignmentRecoverySodBlocked
    }

    const normalizedMetadata = normalizeStatusStageRoutingMetadata(
      nextMetadata,
      task.status,
      nextStatus,
      undefined,
      undefined
    ) || nextMetadata
    const writeResult = deps.db.prepare(`
      UPDATE tasks
      SET status = ?, metadata_json = ?, updated_at = ?, last_mcp_session_id = ?
      WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = COALESCE(?, '{}')${SQLITE_ASSIGNEE_STILL_DEAD_CLAUSE}
    `).run(
      nextStatus,
      JSON.stringify(withNamespace(normalizedMetadata, deps.namespace)),
      now,
      SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY,
      task.id,
      task.status,
      task.updatedAt,
      task.metadataJson,
      assignedAgentId,
      workspaceId,
      livenessThreshold,
      livenessThreshold
    )
    // Nothing was rewritten, so there is nothing to announce: an event or a count here would
    // report a recovery that never happened and would tell the lead the work moved.
    if ((writeResult?.changes ?? 0) === 0) continue

    deps.insertTaskEvent(
      listId,
      task.id,
      'task_updated',
      'system',
      {
        status: { from: task.status, to: nextStatus },
        assignmentRecovery: {
          fromAgentId: assignedAgentId,
          toAgentId: replacement?.id || null,
          mode: replacement
            ? 'reassigned'
            : (isActiveTaskStatus(task.status) ? 'unassigned_to_stage_queue' : 'unassigned_to_ready'),
          ...(sodBlocked ? { sodExcludedAgentIds: selection.sodExcludedAgentIds } : {})
        }
      },
      'system'
    )

    deps.runtimeLogger?.warn('memory-service', 'stale-task-assignment-recovered', {
      workspaceId,
      taskId: task.id,
      fromAgentId: assignedAgentId,
      toAgentId: replacement?.id || null,
      fromStatus: task.status,
      toStatus: nextStatus,
      ...(sodBlocked ? { sodExcludedAgentIds: selection.sodExcludedAgentIds } : {})
    })
    if (sodBlocked) {
      postAssignmentRecoverySodLeadAttention(deps, workspaceId, task.id, task.title, {
        fromAgentId: assignedAgentId,
        stageStatus: nextStatus,
        excludedAgentIds: selection.sodExcludedAgentIds
      })
    }
    recovered++
  }
  return recovered
}

export function sweepStaleBlockedTasksSqlite(deps: AssignmentRecoveryStoreDeps, now = new Date().toISOString()): number {
  const rows = deps.db.prepare(`
    SELECT id, list_id as listId, title, updated_at as updatedAt, metadata_json as metadataJson
    FROM tasks
    WHERE status = 'blocked'
  `).all() as Array<{ id: string; listId: string; title: string; updatedAt: string; metadataJson: string | null }>

  let recovered = 0
  for (const task of rows) {
    const metadata = parseJsonObject(task.metadataJson) || {}
    const isLegacyAssignmentRecoveryBlock =
      readStringValue(metadata.blockedReason) === 'assignment_recovery_no_replacement'
    const assignedAgentId = readStringValue(metadata.assignedAgentId)
    const recoveredFromAgentId = readStringValue(metadata.assignmentRecoveredFrom)
    const previousAgentId = assignedAgentId || recoveredFromAgentId
    const workspaceId = readStringValue(metadata.workspaceId)
    if (!previousAgentId || !workspaceId) continue

    if (!isLegacyAssignmentRecoveryBlock) {
      if (!assignedAgentId) continue
      const agent = deps.db.prepare(`
        SELECT status FROM agent_instances WHERE id = ? AND workspace_id = ? LIMIT 1
      `).get(assignedAgentId, workspaceId) as { status: AgentInstanceStatus } | undefined
      if (!agent || agent.status === 'active') continue
    }

    const activeBlocker = deps.db.prepare(`
      SELECT 1
      FROM task_dependencies d
      JOIN tasks blocker ON blocker.id = d.depends_on_task_id
      WHERE d.task_id = ?
        AND ${dependencyBlocksSql('sqlite', 'd', 'blocker')}
      LIMIT 1
    `).get(task.id) as { 1: number } | undefined
    if (activeBlocker) continue

    const routing = metadata.routing && typeof metadata.routing === 'object'
      ? metadata.routing as Record<string, unknown>
      : {}
    const nextMetadata = withNamespace({
      ...metadata,
      routing: {
        ...routing,
        previousAssignedAgentId: assignedAgentId
      },
      staleBlockedRecoveredAt: now
    }, deps.namespace)
    delete nextMetadata.assignedAgentId
    delete nextMetadata.blockedReason

    const nextStatus = repairStatusStageDrift('blocked', 'ready', nextMetadata)
    const normalizedMetadata = normalizeStatusStageRoutingMetadata(
      nextMetadata,
      'blocked',
      nextStatus,
      undefined,
      { assignedAgentId: null },
      undefined,
      () => false
    ) || nextMetadata

    const writeResult = deps.db.prepare(`
      UPDATE tasks
      SET status = ?, metadata_json = ?, updated_at = ?, last_mcp_session_id = ?
      WHERE id = ? AND status = 'blocked' AND updated_at = ? AND COALESCE(metadata_json, '{}') = COALESCE(?, '{}')
    `).run(
      nextStatus,
      JSON.stringify(normalizedMetadata),
      now,
      SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY,
      task.id,
      task.updatedAt,
      task.metadataJson
    )
    if (writeResult.changes !== 1) continue

    deps.insertTaskEvent(
      task.listId,
      task.id,
      'task_updated',
      'system',
      {
        status: { from: 'blocked', to: nextStatus },
        staleBlockedRecovery: {
          previousAgentId,
          legacyAssignmentRecoveryBlock: isLegacyAssignmentRecoveryBlock
        }
      },
      'system'
    )

    void deps.postChannelMessage({
      workspaceId,
      topic: `workspace/${workspaceId}/lead`,
      sender: 'codorq-integrity-guard',
      message: `Blocked task "${task.title}" auto-reset to ${nextStatus} after assignment recovery found no active blockers.`,
      metadata: {
        event: 'stale_blocked_recovered',
        taskId: task.id,
        previousAgentId,
        nextStatus,
        legacyAssignmentRecoveryBlock: isLegacyAssignmentRecoveryBlock
      }
    })
    recovered++
  }
  return recovered
}

export async function sweepStaleBlockedTasksPostgres(
  deps: AssignmentRecoveryStoreDeps,
  now: string,
  pool: import('pg').Pool
): Promise<number> {
  const result = await pool.query<{
    id: string
    listId: string
    title: string
    metadataJson: string | null
    rowVersion: string
  }>(
    `
    SELECT id, list_id AS "listId", title, metadata_json AS "metadataJson", xmin::text AS "rowVersion"
    FROM tasks
    WHERE status = 'blocked'
    `
  )

  let recovered = 0
  for (const task of result.rows) {
    const metadata = parseJsonObject(task.metadataJson) || {}
    const isLegacyAssignmentRecoveryBlock =
      readStringValue(metadata.blockedReason) === 'assignment_recovery_no_replacement'
    const assignedAgentId = readStringValue(metadata.assignedAgentId)
    const recoveredFromAgentId = readStringValue(metadata.assignmentRecoveredFrom)
    const previousAgentId = assignedAgentId || recoveredFromAgentId
    const workspaceId = readStringValue(metadata.workspaceId)
    if (!previousAgentId || !workspaceId) continue

    if (!isLegacyAssignmentRecoveryBlock) {
      if (!assignedAgentId) continue
      const agent = await pool.query<{ status: AgentInstanceStatus }>(
        `
        SELECT status FROM agent_instances WHERE id = $1 AND workspace_id = $2 LIMIT 1
        `,
        [assignedAgentId, workspaceId]
      )
      const status = agent.rows[0]?.status
      if (!status || status === 'active') continue
    }

    const activeBlocker = await pool.query<{ one: number }>(
      `
      SELECT 1 AS one
      FROM task_dependencies d
      JOIN tasks blocker ON blocker.id = d.depends_on_task_id
      WHERE d.task_id = $1
        AND ${dependencyBlocksSql('postgres', 'd', 'blocker')}
      LIMIT 1
      `,
      [task.id]
    )
    if (activeBlocker.rows.length > 0) continue

    const routing = metadata.routing && typeof metadata.routing === 'object'
      ? metadata.routing as Record<string, unknown>
      : {}
    const nextMetadata = withNamespace({
      ...metadata,
      routing: {
        ...routing,
        previousAssignedAgentId: assignedAgentId
      },
      staleBlockedRecoveredAt: now
    }, deps.namespace)
    delete nextMetadata.assignedAgentId
    delete nextMetadata.blockedReason

    const nextStatus = repairStatusStageDrift('blocked', 'ready', nextMetadata)
    const normalizedMetadata = normalizeStatusStageRoutingMetadata(
      nextMetadata,
      'blocked',
      nextStatus,
      undefined,
      { assignedAgentId: null },
      undefined,
      () => false
    ) || nextMetadata

    const writeResult = await pool.query(
      `
      UPDATE tasks
      SET status = $1, metadata_json = $2, updated_at = $3, last_mcp_session_id = $4
      WHERE id = $5 AND xmin = $6::xid
      `,
      [
        nextStatus,
        JSON.stringify(normalizedMetadata),
        now,
        SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY,
        task.id,
        task.rowVersion
      ]
    )
    if (writeResult.rowCount !== 1) continue

    await pool.query(
      `
      INSERT INTO task_events (
        list_id, task_id, event_type, actor_agent, actor_agent_id, payload_json, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      [
        task.listId,
        task.id,
        'task_updated',
        'system',
        'system',
        JSON.stringify({
          namespace: deps.namespace,
          status: { from: 'blocked', to: nextStatus },
          staleBlockedRecovery: {
            previousAgentId,
            legacyAssignmentRecoveryBlock: isLegacyAssignmentRecoveryBlock
          }
        }),
        now
      ]
    )

    void deps.postChannelMessage({
      workspaceId,
      topic: `workspace/${workspaceId}/lead`,
      sender: 'codorq-integrity-guard',
      message: `Blocked task "${task.title}" auto-reset to ${nextStatus} after assignment recovery found no active blockers.`,
      metadata: {
        event: 'stale_blocked_recovered',
        taskId: task.id,
        previousAgentId,
        nextStatus,
        legacyAssignmentRecoveryBlock: isLegacyAssignmentRecoveryBlock
      }
    })
    recovered++
  }
  return recovered
}

export function restoreRecoveredAssignmentsToReclaimedAgentSqlite(
  deps: AssignmentRecoveryStoreDeps,
  workspaceId: string,
  agentId: string,
  roles: AgentRole[],
  now = new Date().toISOString()
): number {
  const listId = `${deps.namespace}::workspace-${workspaceId}`
  const taskRows = deps.db.prepare(`
    SELECT id, title, status, updated_at as updatedAt, metadata_json as metadataJson
    FROM tasks
    WHERE list_id = ?
      AND status NOT IN ('done', 'cancelled')
  `).all(listId) as Array<{ id: string; title: string; status: TaskStatus; updatedAt: string; metadataJson: string | null }>

  let restored = 0
  for (const task of taskRows) {
    const metadata = parseJsonObject(task.metadataJson) || {}
    const assignedAgentId = readStringValue(metadata.assignedAgentId)
    const recoveredFrom = readStringValue(metadata.assignmentRecoveredFrom)
    if (assignedAgentId || recoveredFrom !== agentId) continue

    const requiredRoles = normalizeStringArray(metadata.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    const roleCompatible = agentSatisfiesRequiredRoles(roles, requiredRoles)
    if (!roleCompatible) continue

    const nextMetadata = {
      ...metadata,
      assignedAgentId: agentId,
      assignmentRecoveredTo: agentId,
      assignmentReclaimedAt: now
    }
    const writeResult = deps.db.prepare(`
      UPDATE tasks
      SET metadata_json = ?, updated_at = ?, last_mcp_session_id = ?
      WHERE id = ? AND status = ? AND updated_at = ? AND COALESCE(metadata_json, '{}') = COALESCE(?, '{}')
    `).run(
      JSON.stringify(withNamespace(nextMetadata, deps.namespace)),
      now,
      SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY,
      task.id,
      task.status,
      task.updatedAt,
      task.metadataJson
    )
    if (writeResult.changes !== 1) continue
    deps.insertTaskEvent(
      listId,
      task.id,
      'task_updated',
      'system',
      {
        status: { from: task.status, to: task.status },
        assignmentRecovery: {
          fromAgentId: agentId,
          toAgentId: agentId,
          mode: 'reclaimed'
        }
      },
      'system'
    )
    restored++
  }
  return restored
}

export type AssignmentRecoveryTarget = Pick<AgentInstanceRecord, 'id' | 'family' | 'roles' | 'isLead' | 'metadata'>

export type AssignmentRecoveryTargetSelection = {
  target: AssignmentRecoveryTarget | null
  /** Role-eligible candidates rejected by separation of duties, in evaluation order. */
  sodExcludedAgentIds: string[]
}

export function selectDeterministicAssignmentRecoveryTarget(
  activeAgents: AssignmentRecoveryTarget[],
  stale: StaleAgentRef,
  metadata: Record<string, unknown>,
  requiredRoles: AgentRole[],
  assignedAgentId: string,
  stageStatus: TaskStatus,
  history: TaskTransitionEntry[] = [],
  rotateReplacementAgentId?: string
): AssignmentRecoveryTargetSelection {
  const sodExcludedAgentIds: string[] = []
  const sodExcluded = collectStageSodExcludedAgentIds(metadata, stageStatus, history)

  if (rotateReplacementAgentId) {
    const replacement = activeAgents.find((agent) => agent.id === rotateReplacementAgentId)
    if (!replacement) return { target: null, sodExcludedAgentIds }
    if (!agentSatisfiesRequiredRoles(replacement.roles, requiredRoles) || replacement.metadata?.paused === true) {
      return { target: null, sodExcludedAgentIds }
    }
    if (sodExcluded.has(replacement.id)) {
      sodExcludedAgentIds.push(replacement.id)
      return { target: null, sodExcludedAgentIds }
    }
    return { target: replacement, sodExcludedAgentIds }
  }

  const roleEligible = activeAgents.filter((agent) =>
    agent.family === stale.family && agentSatisfiesRequiredRoles(agent.roles, requiredRoles) && agent.metadata?.paused !== true
  )
  if (roleEligible.length === 0) return { target: null, sodExcludedAgentIds }

  const routing = metadata.routing && typeof metadata.routing === 'object'
    ? metadata.routing as Record<string, unknown>
    : undefined
  const deterministicIds = [
    readStringValue(routing?.assignedAgentId),
    readStringValue(metadata.assignmentRecoveredFrom)
  ].filter((value): value is string => Boolean(value) && value !== assignedAgentId)

  if (deterministicIds.length === 0) return { target: null, sodExcludedAgentIds }
  const eligibleById = new Map(roleEligible.map((agent) => [agent.id, agent]))
  for (const candidateId of deterministicIds) {
    const candidate = eligibleById.get(candidateId)
    if (!candidate) continue
    if (sodExcluded.has(candidate.id)) {
      if (!sodExcludedAgentIds.includes(candidate.id)) sodExcludedAgentIds.push(candidate.id)
      continue
    }
    return { target: candidate, sodExcludedAgentIds }
  }
  return { target: null, sodExcludedAgentIds }
}

export async function recoverTasksFromStaleAssignmentsPostgres(
  deps: AssignmentRecoveryStoreDeps,
  workspaceId: string,
  staleAgents: StaleAgentRef[],
  now: string,
  pool: import('pg').Pool,
  rotateReplacementAgentId?: string
): Promise<number> {
  if (staleAgents.length === 0) return 0
  const staleById = new Map(staleAgents.map((agent) => [agent.id, agent]))
  const listId = `${deps.namespace}::workspace-${workspaceId}`
  const ttlMs = deps.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const livenessThreshold = new Date(Date.now() - ttlMs).toISOString()
  const activeAgentsResult = await pool.query<{
    id: string
    family: string
    roleJson: string
    isLead: boolean
    metadataJson: string | null
  }>(
    `
    SELECT ai.id, ai.family, ai.role_json AS "roleJson", ai.is_lead AS "isLead", ai.metadata_json AS "metadataJson"
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id AND s.status = 'active'
    WHERE ai.workspace_id = $1 AND ai.status = 'active'
      AND ${postgresAgentIsLiveClause('$2')}
    `,
    [workspaceId, livenessThreshold]
  )
  const activeAgents = activeAgentsResult.rows.map((row) => ({
    id: row.id,
    family: row.family,
    roles: parseJsonArray(row.roleJson).filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole)),
    isLead: (row.isLead as unknown) === 1 || (row.isLead as unknown) === true,
    metadata: parseJsonObject(row.metadataJson)
  }))
  const liveAgentIds = new Set(activeAgents.map((agent) => agent.id))
  const tasksResult = await pool.query<{
    id: string
    title: string
    status: TaskStatus
    metadataJson: string | null
    rowVersion: string
  }>(
    `
    SELECT id, title, status, metadata_json AS "metadataJson", xmin::text AS "rowVersion"
    FROM tasks
    WHERE list_id = $1
      AND status NOT IN ('done', 'cancelled')
    `,
    [listId]
  )

  let recovered = 0
  for (const task of tasksResult.rows) {
    const metadata = parseJsonObject(task.metadataJson) || {}
    const assignedAgentId = readStringValue(metadata.assignedAgentId)
    if (!assignedAgentId || !staleById.has(assignedAgentId)) continue
    // The caller decided this agent was gone before this pass started; an agent_register in the gap
    // makes it live again. Taking its tasks away then strips work from a running agent, so the
    // roster read at the top of this pass has the final say.
    if (liveAgentIds.has(assignedAgentId)) continue

    const stale = staleById.get(assignedAgentId)!
    const requiredRoles = normalizeStringArray(metadata.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    const nextStatus = remapStatusAfterAssignmentRecovery(task.status, true)
    const selection = selectDeterministicAssignmentRecoveryTarget(
      activeAgents,
      stale,
      metadata,
      requiredRoles,
      assignedAgentId,
      nextStatus,
      await readTaskTransitionHistoryPostgres(pool, task.id),
      rotateReplacementAgentId
    )
    const replacement = selection.target
    const sodBlocked = !replacement && selection.sodExcludedAgentIds.length > 0

    const nextMetadata = { ...metadata }
    // blockedReason is a property of the work, not of who is assigned to it: assignment
    // recovery must not erase why a task is blocked (task 92962d60). A blocked task that stays
    // blocked -- remapStatusAfterAssignmentRecovery leaves every non-active status unchanged --
    // must not lose the only recorded explanation for its own status.
    if (replacement) {
      nextMetadata.assignedAgentId = replacement.id
    } else {
      delete nextMetadata.assignedAgentId
    }
    stampAssignmentRecoveryProvenance(nextMetadata, metadata, task.status, assignedAgentId, now)
    if (replacement) nextMetadata.assignmentRecoveredTo = replacement.id
    else delete nextMetadata.assignmentRecoveredTo
    if (sodBlocked) {
      nextMetadata.assignmentRecoverySodBlocked = {
        at: now,
        stageStatus: nextStatus,
        excludedAgentIds: selection.sodExcludedAgentIds
      }
    } else {
      delete nextMetadata.assignmentRecoverySodBlocked
    }

    const normalizedMetadata = normalizeStatusStageRoutingMetadata(
      nextMetadata,
      task.status,
      nextStatus,
      undefined,
      undefined
    ) || nextMetadata
    const writeResult = await pool.query(
      `
      UPDATE tasks
      SET status = $1, metadata_json = $2, updated_at = $3, last_mcp_session_id = $4
      WHERE id = $5 AND xmin = $9::xid${POSTGRES_ASSIGNEE_STILL_DEAD_CLAUSE}
      `,
      [
        nextStatus,
        JSON.stringify(withNamespace(normalizedMetadata, deps.namespace)),
        now,
        SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY,
        task.id,
        assignedAgentId,
        workspaceId,
        livenessThreshold,
        task.rowVersion
      ]
    )
    // Nothing was rewritten, so there is nothing to announce: an event or a count here would
    // report a recovery that never happened and would tell the lead the work moved.
    if ((writeResult?.rowCount ?? 0) === 0) continue

    await pool.query(
      `
      INSERT INTO task_events (
        list_id, task_id, event_type, actor_agent, actor_agent_id, payload_json, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      [
        listId,
        task.id,
        'task_updated',
        'system',
        'system',
        JSON.stringify({
          namespace: deps.namespace,
          status: { from: task.status, to: nextStatus },
          assignmentRecovery: {
            fromAgentId: assignedAgentId,
            toAgentId: replacement?.id || null,
            mode: replacement
              ? 'reassigned'
              : (isActiveTaskStatus(task.status) ? 'unassigned_to_stage_queue' : 'unassigned_to_ready'),
            ...(sodBlocked ? { sodExcludedAgentIds: selection.sodExcludedAgentIds } : {})
          }
        }),
        now
      ]
    )
    if (sodBlocked) {
      postAssignmentRecoverySodLeadAttention(deps, workspaceId, task.id, task.title, {
        fromAgentId: assignedAgentId,
        stageStatus: nextStatus,
        excludedAgentIds: selection.sodExcludedAgentIds
      })
    }
    recovered++
  }
  return recovered
}

export async function restoreRecoveredAssignmentsToReclaimedAgentPostgres(
  deps: AssignmentRecoveryStoreDeps,
  workspaceId: string,
  agentId: string,
  roles: AgentRole[],
  now: string,
  pool: import('pg').Pool
): Promise<number> {
  const listId = `${deps.namespace}::workspace-${workspaceId}`
  const tasksResult = await pool.query<{
    id: string
    title: string
    status: TaskStatus
    metadataJson: string | null
    rowVersion: string
  }>(
    `
    SELECT id, title, status, metadata_json AS "metadataJson", xmin::text AS "rowVersion"
    FROM tasks
    WHERE list_id = $1
      AND status NOT IN ('done', 'cancelled')
    `,
    [listId]
  )

  let restored = 0
  for (const task of tasksResult.rows) {
    const metadata = parseJsonObject(task.metadataJson) || {}
    const assignedAgentId = readStringValue(metadata.assignedAgentId)
    const recoveredFrom = readStringValue(metadata.assignmentRecoveredFrom)
    if (assignedAgentId || recoveredFrom !== agentId) continue

    const requiredRoles = normalizeStringArray(metadata.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    const roleCompatible = agentSatisfiesRequiredRoles(roles, requiredRoles)
    if (!roleCompatible) continue

    const nextMetadata = {
      ...metadata,
      assignedAgentId: agentId,
      assignmentRecoveredTo: agentId,
      assignmentReclaimedAt: now
    }
    const writeResult = await pool.query(
      `
      UPDATE tasks
      SET metadata_json = $1, updated_at = $2, last_mcp_session_id = $3
      WHERE id = $4 AND xmin = $5::xid
      `,
      [
        JSON.stringify(withNamespace(nextMetadata, deps.namespace)),
        now,
        SYSTEM_TASK_PROVENANCE_ASSIGNMENT_RECOVERY,
        task.id,
        task.rowVersion
      ]
    )
    if (writeResult.rowCount !== 1) continue
    await pool.query(
      `
      INSERT INTO task_events (
        list_id, task_id, event_type, actor_agent, actor_agent_id, payload_json, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      [
        listId,
        task.id,
        'task_updated',
        'system',
        'system',
        JSON.stringify({
          namespace: deps.namespace,
          status: { from: task.status, to: task.status },
          assignmentRecovery: {
            fromAgentId: agentId,
            toAgentId: agentId,
            mode: 'reclaimed'
          }
        }),
        now
      ]
    )
    restored++
  }
  return restored
}
