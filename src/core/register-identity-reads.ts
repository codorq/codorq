import type { RuntimeLogger } from '../runtime/logger.js'
import type { LiveEventType } from './event-bus.js'
import { readStringValue, parseJsonObject } from './metadata-utils.js'
import {
  isProcessAlive,
  BOUND_SESSION_PROCESS_DEAD_EXIT_REASON,
  REVIVABLE_EXIT_REASON_VALUES
} from './agent-liveness.js'
import { resolveOperatorCallsign } from './callsign.js'
import {
  IDENTITY_GUARD_LIVE_SESSION_MS,
  isTombstonedIdentity,
  type LeadIdentitySnapshot
} from './register-identity-helpers.js'

const REVIVABLE_LABEL_RESERVATION_WINDOW_MS = 24 * 60 * 60 * 1000

const RECOVERABLE_PROCESS_DEAD_LABEL_SQL =
  `(exit_reason IS NULL OR exit_reason != '${BOUND_SESSION_PROCESS_DEAD_EXIT_REASON}' OR EXISTS (` +
  `SELECT 1 FROM terminal_bindings tb WHERE tb.agent_id = agent_instances.id AND tb.workspace_id = agent_instances.workspace_id AND tb.status <> 'replaced' AND tb.replaced_by_agent_id IS NULL))`

type ReservedLabelRow = {
  family: string
  displayName: string | null
  metadataJson: string | null
  status?: string | null
  exitReason?: string | null
}

function mapReservedOperatorLabels(workspaceId: string, rows: ReadonlyArray<ReservedLabelRow>): string[] {
  return rows
    .map((row) => {
      const metadata = parseJsonObject(row.metadataJson)
      if (isTombstonedIdentity({ status: row.status, exitReason: row.exitReason, metadata })) return undefined
      const logicalName = readStringValue(metadata?.logicalDisplayName) || readStringValue(row.displayName || undefined)
      if (!logicalName) return undefined
      return resolveOperatorCallsign({ family: row.family, workspaceId, logicalName, metadata })
    })
    .filter((value): value is string => Boolean(value))
}

export interface RegisterIdentityReadsDeps {
  db: any
  options: {
    runtimeLogger?: RuntimeLogger
  }
  publishLiveEvent(type: LiveEventType, workspaceId: string | undefined, payload: Record<string, unknown>): void
}

export function getAgentDisplayNameByIdSqlite(deps: RegisterIdentityReadsDeps, agentId: string): string | undefined {
  const row = deps.db.prepare('SELECT display_name as displayName FROM agent_instances WHERE id = ? LIMIT 1')
    .get(agentId) as { displayName: string | null } | undefined
  return readStringValue(row?.displayName || undefined)
}

// Identity guard: report the session id of a DIFFERENT live terminal that currently
// owns `agentId`, or null when reuse is safe (no owner, the same registering session,
// or a dead/stale owner). "Live" means the owning session's process is alive or it
// heartbeated within the recency window.
export function findConflictingLiveSessionForAgentSqlite(deps: RegisterIdentityReadsDeps, agentId: string, registeringSessionId?: string): string | null {
  const liveThreshold = new Date(Date.now() - IDENTITY_GUARD_LIVE_SESSION_MS).toISOString()
  const row = deps.db.prepare(`
    SELECT s.id as sessionId, s.pid as pid, s.updated_at as updatedAt
    FROM agent_instances ai
    JOIN sessions s ON s.id = ai.session_id
    WHERE ai.id = ? AND ai.status IN ('active', 'idle') AND ai.session_id IS NOT NULL AND s.status = 'active'
    LIMIT 1
  `).get(agentId) as { sessionId: string; pid: number | null; updatedAt: string | null } | undefined
  if (!row) return null
  if (registeringSessionId && row.sessionId === registeringSessionId) return null
  const heartbeatFresh = !!row.updatedAt && new Date(row.updatedAt).toISOString() > liveThreshold
  return (isProcessAlive(row.pid) || heartbeatFresh) ? row.sessionId : null
}

export async function findConflictingLiveSessionForAgentPostgres(pool: import('pg').Pool, agentId: string, registeringSessionId?: string): Promise<string | null> {
  const liveThreshold = new Date(Date.now() - IDENTITY_GUARD_LIVE_SESSION_MS).toISOString()
  const res = await pool.query<{ sessionId: string; pid: number | null; updatedAt: string | Date | null }>(`
    SELECT s.id as "sessionId", s.pid as pid, s.updated_at as "updatedAt"
    FROM agent_instances ai
    JOIN sessions s ON s.id = ai.session_id
    WHERE ai.id = $1 AND ai.status IN ('active', 'idle') AND ai.session_id IS NOT NULL AND s.status = 'active'
    LIMIT 1
  `, [agentId])
  const row = res.rows[0]
  if (!row) return null
  if (registeringSessionId && row.sessionId === registeringSessionId) return null
  const heartbeatFresh = !!row.updatedAt && new Date(row.updatedAt).toISOString() > liveThreshold
  return (isProcessAlive(row.pid) || heartbeatFresh) ? row.sessionId : null
}

export function recordIdentityGuardRefusal(
  deps: RegisterIdentityReadsDeps,
  workspaceId: string,
  family: string,
  candidateId: string,
  conflictingSessionId: string,
  registeringSessionId: string | undefined,
  priorReason: string | null
): void {
  deps.options.runtimeLogger?.warn('memory-service', 'identity-guard-refused-reuse', {
    workspaceId,
    family,
    candidateId,
    conflictingSessionId,
    registeringSessionId: registeringSessionId || null,
    priorReason: priorReason || null
  })
  deps.publishLiveEvent('agent.identity_guard', workspaceId, {
    candidateId,
    conflictingSessionId,
    registeringSessionId: registeringSessionId || null
  })
}

export function getLeadIdentitySnapshotSqlite(deps: RegisterIdentityReadsDeps, workspaceId: string, leadAgentId: string): LeadIdentitySnapshot | null {
  const row = deps.db.prepare(`
    SELECT id, display_name as displayName, metadata_json as metadataJson, is_lead as isLead, status
    FROM agent_instances WHERE id = ? AND workspace_id = ? LIMIT 1
  `).get(leadAgentId, workspaceId) as { id: string; displayName: string | null; metadataJson: string | null; isLead: number; status: string } | undefined
  if (!row || row.isLead !== 1) return null
  const metadata = parseJsonObject(row.metadataJson)
  return {
    agentId: row.id,
    operatorLabel: readStringValue(metadata?.operatorLabel) || readStringValue(row.displayName || undefined),
    displayName: readStringValue(row.displayName || undefined),
    logicalName: readStringValue(metadata?.logicalDisplayName) || readStringValue(row.displayName || undefined)
  }
}

export async function getLeadIdentitySnapshotPostgres(
  pool: import('pg').Pool,
  workspaceId: string,
  leadAgentId: string
): Promise<LeadIdentitySnapshot | null> {
  const result = await pool.query<{ id: string; displayName: string | null; metadataJson: string | null; isLead: number | boolean; status: string }>(
    `SELECT id, display_name as "displayName", metadata_json as "metadataJson", is_lead as "isLead", status
     FROM agent_instances WHERE id = $1 AND workspace_id = $2 LIMIT 1`,
    [leadAgentId, workspaceId]
  )
  const row = result.rows[0]
  if (!row) return null
  const isLead = row.isLead === 1 || row.isLead === true
  if (!isLead) return null
  const metadata = parseJsonObject(row.metadataJson)
  return {
    agentId: row.id,
    operatorLabel: readStringValue(metadata?.operatorLabel) || readStringValue(row.displayName || undefined),
    displayName: readStringValue(row.displayName || undefined),
    logicalName: readStringValue(metadata?.logicalDisplayName) || readStringValue(row.displayName || undefined)
  }
}

export function listAgentDisplayNamesSqlite(deps: RegisterIdentityReadsDeps, workspaceId: string, _family: string): string[] {
  const rows = deps.db.prepare('SELECT display_name as displayName FROM agent_instances WHERE workspace_id = ?')
    .all(workspaceId) as Array<{ displayName: string | null }>
  return rows.map((row) => readStringValue(row.displayName || undefined)).filter((value): value is string => Boolean(value))
}

export function listActiveAgentDisplayNamesSqlite(deps: RegisterIdentityReadsDeps, workspaceId: string, excludeId: string | null): string[] {
  const rows = excludeId
    ? deps.db.prepare("SELECT display_name as displayName FROM agent_instances WHERE workspace_id = ? AND status = 'active' AND id != ?")
        .all(workspaceId, excludeId) as Array<{ displayName: string | null }>
    : deps.db.prepare("SELECT display_name as displayName FROM agent_instances WHERE workspace_id = ? AND status = 'active'")
        .all(workspaceId) as Array<{ displayName: string | null }>
  return rows.map((row) => readStringValue(row.displayName || undefined)).filter((value): value is string => Boolean(value))
}

export function listActiveAgentOperatorLabelsSqlite(deps: RegisterIdentityReadsDeps, workspaceId: string, excludeId: string | null): string[] {
  // Labels stay reserved for every identity that can still come back: live agents,
  // transport-dead ones, and recently expired ghosts whose expiry did not retire the slot —
  // a heartbeat-gap TTL expiry, a bare 'rotate', a process-dead identity with an unreplaced
  // terminal binding, or a legacy row expired before that reason was stamped. Deliberate
  // unregister, genuine supersession (replacedByAgentId or replaced binding), and aged-out
  // windows free the slot.
  const revivableCutoff = new Date(Date.now() - REVIVABLE_LABEL_RESERVATION_WINDOW_MS).toISOString()
  const revivableReasonPlaceholders = REVIVABLE_EXIT_REASON_VALUES.map(() => '?').join(',')
  const labelHolderFilter = `(status IN ('active', 'idle', 'transport_dead') OR (status = 'expired' AND (exit_reason IS NULL OR exit_reason IN (${revivableReasonPlaceholders})) AND expires_at >= ? AND ${RECOVERABLE_PROCESS_DEAD_LABEL_SQL}))`
  const selectCols = 'family, display_name as displayName, metadata_json as metadataJson, status, exit_reason as exitReason'
  const rows = excludeId
    ? deps.db.prepare(`SELECT ${selectCols} FROM agent_instances WHERE workspace_id = ? AND ${labelHolderFilter} AND id != ?`)
        .all(workspaceId, ...REVIVABLE_EXIT_REASON_VALUES, revivableCutoff, excludeId) as ReservedLabelRow[]
    : deps.db.prepare(`SELECT ${selectCols} FROM agent_instances WHERE workspace_id = ? AND ${labelHolderFilter}`)
        .all(workspaceId, ...REVIVABLE_EXIT_REASON_VALUES, revivableCutoff) as ReservedLabelRow[]
  return mapReservedOperatorLabels(workspaceId, rows)
}

export async function listAgentDisplayNamesPostgres(pool: import('pg').Pool, workspaceId: string, _family: string): Promise<string[]> {
  const result = await pool.query<{ displayName: string | null }>(
    'SELECT display_name as "displayName" FROM agent_instances WHERE workspace_id = $1',
    [workspaceId]
  )
  return result.rows.map((row) => readStringValue(row.displayName || undefined)).filter((value): value is string => Boolean(value))
}

export async function listActiveAgentDisplayNamesPostgres(pool: import('pg').Pool, workspaceId: string, excludeId: string | null): Promise<string[]> {
  const result = excludeId
    ? await pool.query<{ displayName: string | null }>(
        "SELECT display_name as \"displayName\" FROM agent_instances WHERE workspace_id = $1 AND status = 'active' AND id != $2",
        [workspaceId, excludeId]
      )
    : await pool.query<{ displayName: string | null }>(
        "SELECT display_name as \"displayName\" FROM agent_instances WHERE workspace_id = $1 AND status = 'active'",
        [workspaceId]
      )
  return result.rows.map((row) => readStringValue(row.displayName || undefined)).filter((value): value is string => Boolean(value))
}

export async function listActiveAgentOperatorLabelsPostgres(pool: import('pg').Pool, workspaceId: string, excludeId: string | null): Promise<string[]> {
  // Mirrors listActiveAgentOperatorLabelsSqlite: labels of recoverable identities
  // (live, transport-dead, recently expired with a revivable reason and unreplaced binding) stay reserved.
  const revivableCutoff = new Date(Date.now() - REVIVABLE_LABEL_RESERVATION_WINDOW_MS).toISOString()
  const labelHolderFilter = `(status IN ('active', 'idle', 'transport_dead') OR (status = 'expired' AND (exit_reason IS NULL OR exit_reason = ANY($2::text[])) AND expires_at >= $3 AND ${RECOVERABLE_PROCESS_DEAD_LABEL_SQL}))`
  const selectCols = 'family, display_name as "displayName", metadata_json as "metadataJson", status, exit_reason as "exitReason"'
  const result = excludeId
    ? await pool.query<ReservedLabelRow>(
        `SELECT ${selectCols} FROM agent_instances WHERE workspace_id = $1 AND ${labelHolderFilter} AND id != $4`,
        [workspaceId, [...REVIVABLE_EXIT_REASON_VALUES], revivableCutoff, excludeId]
      )
    : await pool.query<ReservedLabelRow>(
        `SELECT ${selectCols} FROM agent_instances WHERE workspace_id = $1 AND ${labelHolderFilter}`,
        [workspaceId, [...REVIVABLE_EXIT_REASON_VALUES], revivableCutoff]
      )
  return mapReservedOperatorLabels(workspaceId, result.rows)
}
