import { agentEndState, type AgentEndState } from './agent-end-state.js'
// Agents domain: agent-instance record types, row mapper, and read/list queries
// (service.ts split slice 4). Identity/register/reaper/wake hot paths intentionally
// stay in service.ts — do not move them here without a dedicated slice.
import type { StorageAdapter } from '../db/adapter.js'
import { AGENT_ROLES, type AgentRole } from '../agents.js'
import { computeAgentLivenessSignal, isAgentIdentityLive, DEFAULT_AGENT_HEARTBEAT_TTL_MS } from './agent-liveness.js'
import { resolveOperatorCallsign } from './callsign.js'
import { readStringValue, parseJsonObject } from './metadata-utils.js'

export type AgentInstanceStatus = 'active' | 'idle' | 'expired' | 'transport_dead'

export interface AgentInstanceRow {
  id: string
  workspaceId: string
  family: string
  displayName: string
  roleJson: string
  sessionId: string | null
  isLead: number
  leadState: 'provisional' | 'locked' | 'stale_locked' | null
  status: 'active' | 'idle' | 'expired' | 'transport_dead'
  registeredAt: string
  expiresAt: string | null
  exit_reason: string | null
  metadataJson: string | null
  model: string | null
  sessionPid?: number | null
  sessionUpdatedAt?: string | null
  agentUpdatedAt?: string | null
  hasLiveTerminalBinding?: number | null
}

export interface AgentInstanceRecord {
  id: string
  agentInstanceId: string
  workspaceId: string
  family: string
  displayName: string
  logicalName: string
  operatorLabel: string
  roles: AgentRole[]
  sessionId?: string
  isLead: boolean
  isLive: boolean
  livenessSignal?: 'pid' | 'heartbeat' | 'stale' | 'stale_binding'
  leadState?: 'provisional' | 'locked' | 'stale_locked'
  status: AgentInstanceStatus
  registeredAt: string
  lastHeartbeatAt?: string
  expiresAt?: string
  exitReason?: string
  endState?: AgentEndState
  metadata?: Record<string, unknown>
  model?: string
  capabilityTier?: number
  worktreePath?: string
}

export interface AgentsServiceDeps {
  getAdapter: () => StorageAdapter
  getSqliteDb: () => any
  agentHeartbeatTtlMs: () => number | undefined
}

// Local copy: service.ts keeps its own for remaining callers (agent-reclaim.ts precedent).
function parseJsonArray(input: string | null): unknown[] {
  if (!input) return []
  try {
    const parsed = JSON.parse(input)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function toAgentInstanceRecord(row: AgentInstanceRow, ttlMs?: number): AgentInstanceRecord {
  const parsedRoles = parseJsonArray(row.roleJson)
  const roles = parsedRoles
    .filter((value): value is string => typeof value === 'string' && AGENT_ROLES.includes(value as AgentRole))
    .map((value) => value as AgentRole)
  const metadata = parseJsonObject(row.metadataJson)
  const model = row.model || (typeof metadata?.model === 'string' ? metadata.model : undefined)
  const worktreePath = typeof metadata?.worktreePath === 'string' ? metadata.worktreePath : undefined
  const isLive = row.sessionPid !== undefined || row.sessionUpdatedAt !== undefined || row.agentUpdatedAt !== undefined || row.hasLiveTerminalBinding !== undefined
    ? isAgentIdentityLive({
        agentStatus: row.status,
        sessionPid: row.sessionPid ?? null,
        sessionUpdatedAt: row.sessionUpdatedAt ?? null,
        agentUpdatedAt: row.agentUpdatedAt ?? null,
        hasLiveTerminalBinding: row.hasLiveTerminalBinding === 1,
        ttlMs
      })
    : (row as any).isLive === 1 || (row as any).isLive === true
  const livenessSignal = row.sessionPid !== undefined || row.sessionUpdatedAt !== undefined || row.agentUpdatedAt !== undefined || row.hasLiveTerminalBinding !== undefined
    ? computeAgentLivenessSignal({
        sessionPid: row.sessionPid ?? null,
        sessionUpdatedAt: row.sessionUpdatedAt ?? null,
        agentUpdatedAt: row.agentUpdatedAt ?? null,
        hasLiveTerminalBinding: row.hasLiveTerminalBinding === 1,
        ttlMs
      })
    : (isLive ? 'heartbeat' : 'stale')
  // Authority, decided deliberately (task 432158ef, finding 6282c7ed) because two live captures
  // read these as contradicting each other when they are in fact different things:
  //   operatorLabel / displayName -> ALWAYS the callsign ('cx-codorq-alpha'). Operator-facing.
  //   logicalName                 -> ALWAYS the logical id ('codex-codorq-695'). Internal.
  // They cannot disagree about which agent they describe: operatorLabel is DERIVED from
  // logicalName just below, not resolved independently. The record deliberately surfaces the
  // callsign as `displayName` even though the display_name COLUMN stores the logical form, so any
  // reader that goes to the column or to metadata.displayName instead of the record gets the
  // internal shape - that is the one way the raw id can still reach a human, and it is what the
  // reported "divergence" actually was.
  const logicalName = readStringValue(metadata?.logicalDisplayName) || row.displayName
  const operatorLabel = resolveOperatorCallsign({
    family: row.family,
    workspaceId: row.workspaceId,
    logicalName,
    metadata
  })
  return {
    id: row.id,
    agentInstanceId: row.id,
    workspaceId: row.workspaceId,
    family: row.family,
    displayName: operatorLabel,
    logicalName,
    operatorLabel,
    roles,
    sessionId: row.sessionId || undefined,
    isLead: row.isLead === 1 || (row.isLead as unknown) === true,
    isLive,
    livenessSignal,
    leadState: row.leadState || undefined,
    status: row.status,
    registeredAt: row.registeredAt,
    lastHeartbeatAt: row.sessionUpdatedAt || row.agentUpdatedAt || undefined,
    expiresAt: row.expiresAt || undefined,
    exitReason: row.exit_reason || undefined,
    endState: agentEndState({ status: row.status, exitReason: row.exit_reason }),
    metadata,
    model: model || undefined,
    worktreePath
  }
}

export function listActiveAgentInstances(deps: AgentsServiceDeps, workspaceId: string, options: { includeHistoricalRoster?: boolean } = {}): AgentInstanceRecord[] {
  const ttlMs = deps.agentHeartbeatTtlMs() || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = new Date(Date.now() - ttlMs).toISOString()
  const includeHistoricalRoster = options.includeHistoricalRoster === true
  const rows = deps.getSqliteDb()
    .prepare(
      `
      SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.display_name as displayName, ai.role_json as roleJson,
             ai.session_id as sessionId, ai.is_lead as isLead, ai.lead_state as leadState, ai.status, ai.model, ai.registered_at as registeredAt,
             ai.expires_at as expiresAt, ai.exit_reason as exit_reason, ai.metadata_json as metadataJson, ai.updated_at as agentUpdatedAt,
             s.pid as sessionPid, CASE WHEN s.status = 'active' THEN s.updated_at ELSE NULL END as sessionUpdatedAt,
             CASE WHEN tb.status = 'live' THEN 1 ELSE 0 END as hasLiveTerminalBinding
      FROM agent_instances ai
      LEFT JOIN sessions s ON s.id = ai.session_id
      LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id AND tb.status = 'live'
      WHERE ai.workspace_id = ? AND ai.status = 'active'
      ${includeHistoricalRoster ? '' : "AND ( (s.id IS NOT NULL AND s.status = 'active' AND ((s.updated_at > ? AND ai.updated_at > ?) OR s.pid IS NOT NULL)) OR tb.id IS NOT NULL )"}
      ORDER BY ai.registered_at ASC
    `
    )
    .all(...(includeHistoricalRoster ? [workspaceId] : [workspaceId, threshold, threshold])) as Array<AgentInstanceRow>
  return rows.map((row) => toAgentInstanceRecord(row, ttlMs))
}

export function listActiveAgentInstancesBySession(deps: AgentsServiceDeps, workspaceId: string, sessionId: string): AgentInstanceRecord[] {
  const ttlMs = deps.agentHeartbeatTtlMs() || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const rows = deps.getSqliteDb().prepare(`
    SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.display_name as displayName, ai.role_json as roleJson,
           ai.session_id as sessionId, ai.is_lead as isLead, ai.lead_state as leadState, ai.status, ai.model, ai.registered_at as registeredAt,
           ai.expires_at as expiresAt, ai.exit_reason as exit_reason, ai.metadata_json as metadataJson, ai.updated_at as agentUpdatedAt,
           s.pid as sessionPid, CASE WHEN s.status = 'active' THEN s.updated_at ELSE NULL END as sessionUpdatedAt,
           CASE WHEN tb.status = 'live' THEN 1 ELSE 0 END as hasLiveTerminalBinding
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id
    LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id AND tb.status = 'live'
    WHERE ai.workspace_id = ? AND ai.session_id = ? AND ai.status = 'active'
    ORDER BY ai.registered_at ASC
  `).all(workspaceId, sessionId) as Array<AgentInstanceRow>
  return rows.map((row) => toAgentInstanceRecord(row, ttlMs))
}

export function getAgentInstanceById(deps: AgentsServiceDeps, agentId: string): AgentInstanceRecord | null {
  const adapter = deps.getAdapter()
  let row: any
  if (adapter.engine === 'sqlite') {
    row = adapter.requireSqlite().prepare(`
      SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.display_name as displayName, ai.role_json as roleJson,
             ai.session_id as sessionId, ai.is_lead as isLead, ai.lead_state as leadState, ai.status, ai.model, ai.registered_at as registeredAt,
             ai.expires_at as expiresAt, ai.exit_reason as exit_reason, ai.metadata_json as metadataJson, ai.updated_at as agentUpdatedAt,
             s.pid as sessionPid, CASE WHEN s.status = 'active' THEN s.updated_at ELSE NULL END as sessionUpdatedAt
      FROM agent_instances ai
      LEFT JOIN sessions s ON s.id = ai.session_id
      WHERE ai.id = ?
    `).get(agentId)
  } else {
    throw new Error('getAgentInstanceById called synchronously on Postgres engine. Migrate caller to async.')
  }
  if (!row) return null
  return toAgentInstanceRecord(row)
}

export async function getAgentInstanceByIdAsync(deps: AgentsServiceDeps, agentId: string): Promise<AgentInstanceRecord | null> {
  if (deps.getAdapter().engine === 'sqlite') {
    return getAgentInstanceById(deps, agentId)
  }
  const pool = deps.getAdapter().requirePostgres()
  const result = await pool.query<AgentInstanceRow>(
    `
    SELECT ai.id, ai.workspace_id as "workspaceId", ai.family, ai.display_name as "displayName", ai.role_json as "roleJson",
           ai.session_id as "sessionId", ai.is_lead as "isLead", ai.lead_state as "leadState", ai.status, ai.model,
           to_char(ai.registered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "registeredAt",
           CASE WHEN ai.expires_at IS NULL THEN NULL ELSE to_char(ai.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END as "expiresAt",
           ai.exit_reason as "exit_reason",
           ai.metadata_json as "metadataJson",
           to_char(ai.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "agentUpdatedAt",
           s.pid as "sessionPid",
           CASE WHEN s.status = 'active' THEN to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END as "sessionUpdatedAt"
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id
    WHERE ai.id = $1
    `,
    [agentId]
  )
  const row = result.rows[0]
  return row ? toAgentInstanceRecord(row) : null
}

export async function getLastExpiredAgentByDisplayNameAsync(deps: AgentsServiceDeps, workspaceId: string, family: string, displayName: string): Promise<AgentInstanceRecord | null> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const result = await pool.query<AgentInstanceRow>(
      `
      SELECT *
      FROM agent_instances
      WHERE workspace_id = $1 AND family = $2 AND display_name = $3
        AND status = 'expired'
      ORDER BY updated_at DESC
      LIMIT 1
      `,
      [workspaceId, family, displayName]
    )
    const row = result.rows[0]
    return row ? toAgentInstanceRecord(row) : null
  } else {
    const db = adapter.requireSqlite()
    const row = db.prepare(`
      SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.display_name as displayName, ai.role_json as roleJson,
             ai.session_id as sessionId, ai.is_lead as isLead, ai.lead_state as leadState, ai.status, ai.model, ai.registered_at as registeredAt,
             ai.expires_at as expiresAt, ai.exit_reason as exit_reason, ai.metadata_json as metadataJson, ai.updated_at as agentUpdatedAt,
             s.pid as sessionPid, CASE WHEN s.status = 'active' THEN s.updated_at ELSE NULL END as sessionUpdatedAt
      FROM agent_instances ai
      LEFT JOIN sessions s ON s.id = ai.session_id
      WHERE ai.workspace_id = ? AND ai.family = ? AND ai.display_name = ?
        AND ai.status = 'expired'
      ORDER BY ai.updated_at DESC
      LIMIT 1
    `).get(workspaceId, family, displayName) as AgentInstanceRow | undefined
    return row ? toAgentInstanceRecord(row) : null
  }
}

export async function listActiveAgentInstancesAsync(deps: AgentsServiceDeps, workspaceId: string, options: { includeHistoricalRoster?: boolean } = {}): Promise<AgentInstanceRecord[]> {
  if (deps.getAdapter().engine === 'sqlite') {
    return listActiveAgentInstances(deps, workspaceId, options)
  }
  const pool = deps.getAdapter().requirePostgres()
  const ttlMs = deps.agentHeartbeatTtlMs() || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = new Date(Date.now() - ttlMs).toISOString()
  const includeHistoricalRoster = options.includeHistoricalRoster === true
  const params: unknown[] = [workspaceId]
  let livenessClause = ''
  if (!includeHistoricalRoster) {
    params.push(threshold)
    livenessClause = "AND ( (s.id IS NOT NULL AND s.status = 'active' AND ((s.updated_at > $2 AND ai.updated_at > $2) OR s.pid IS NOT NULL)) OR tb.id IS NOT NULL )"
  }
  const result = await pool.query<AgentInstanceRow>(
    `
    SELECT ai.id, ai.workspace_id as "workspaceId", ai.family, ai.display_name as "displayName", ai.role_json as "roleJson",
           ai.session_id as "sessionId", ai.is_lead as "isLead", ai.lead_state as "leadState", ai.status, ai.model,
           to_char(ai.registered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "registeredAt",
           CASE WHEN ai.expires_at IS NULL THEN NULL ELSE to_char(ai.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END as "expiresAt",
           ai.metadata_json as "metadataJson",
           to_char(ai.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "agentUpdatedAt",
           s.pid as "sessionPid",
           CASE WHEN s.status = 'active' THEN to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END as "sessionUpdatedAt",
           CASE WHEN tb.id IS NOT NULL THEN 1 ELSE 0 END as "hasLiveTerminalBinding"
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id
    LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id AND tb.status = 'live'
    WHERE ai.workspace_id = $1 AND ai.status = 'active'
    ${livenessClause}
    ORDER BY ai.registered_at ASC
    `,
    params
  )
  return result.rows.map((row) => toAgentInstanceRecord(row, ttlMs))
}

// Diagnostic companion to the roster predicate above: active agents whose own
// agent row shows activity inside the heartbeat TTL, regardless of session or
// binding state. workspace_consistency_check compares this set against the
// roster-visible set to surface working agents the roster predicate drops.
export async function listActiveAgentsWithFreshActivityAsync(
  deps: AgentsServiceDeps,
  workspaceId: string
): Promise<Array<{ id: string; displayName: string; updatedAt: string }>> {
  const ttlMs = deps.agentHeartbeatTtlMs() || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = new Date(Date.now() - ttlMs).toISOString()
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    return adapter.requireSqlite().prepare(`
      SELECT id, display_name as displayName, updated_at as updatedAt
      FROM agent_instances
      WHERE workspace_id = ? AND status = 'active' AND updated_at > ?
    `).all(workspaceId, threshold) as Array<{ id: string; displayName: string; updatedAt: string }>
  }
  const result = await adapter.requirePostgres().query<{ id: string; displayName: string; updatedAt: string }>(
    `
    SELECT id, display_name as "displayName",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt"
    FROM agent_instances
    WHERE workspace_id = $1 AND status = 'active' AND updated_at > $2
    `,
    [workspaceId, threshold]
  )
  return result.rows
}

export async function listRegisteredAgentsAsync(deps: AgentsServiceDeps, workspaceId: string, options: { includeEnded?: boolean } = {}): Promise<AgentInstanceRecord[]> {
  const adapter = deps.getAdapter()
  const ttlMs = deps.agentHeartbeatTtlMs() || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  // History remains available through the roster API. Health only loads ended identities with
  // outstanding work or current lead ownership, rather than every old closed lifetime.
  const assignedId = adapter.engine === 'sqlite' ? "json_extract(t.metadata_json, '$.assignedAgentId')" : "t.metadata_json::jsonb->>'assignedAgentId'"
  // The candidate set is computed once for the workspace, not once per expired row: a correlated
  // EXISTS re-parsed every outstanding task's metadata for each of the workspace's expired
  // identities, which grow without bound (task 3148f8cb).
  const ws = adapter.engine === 'sqlite' ? '?' : '$1'
  const endedClause = options.includeEnded ? `OR (ai.status = 'expired' AND ai.id IN (
    SELECT w.lead_agent_id FROM workspaces w WHERE w.id = ${ws} AND w.lead_agent_id IS NOT NULL
    UNION
    SELECT ${assignedId} FROM tasks t JOIN workspaces w ON w.id = ${ws}
      WHERE t.list_id = w.namespace || '::workspace-' || w.id AND t.status IN ${RECOVERY_TASK_STATUSES_SQL}
        AND ${assignedId} IS NOT NULL
  ))` : ''
  if (adapter.engine === 'sqlite') {
    const rows = adapter.requireSqlite().prepare(
      `
      SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.display_name as displayName, ai.role_json as roleJson,
             ai.session_id as sessionId, ai.is_lead as isLead, ai.lead_state as leadState, ai.status, ai.model, ai.registered_at as registeredAt,
             ai.expires_at as expiresAt, ai.exit_reason as exit_reason, ai.metadata_json as metadataJson, ai.updated_at as agentUpdatedAt,
             s.pid as sessionPid, CASE WHEN s.status = 'active' THEN s.updated_at ELSE NULL END as sessionUpdatedAt,
             CASE WHEN tb.id IS NOT NULL THEN 1 ELSE 0 END as hasLiveTerminalBinding
      FROM agent_instances ai
      LEFT JOIN sessions s ON s.id = ai.session_id
      LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id AND tb.status = 'live'
      WHERE ai.workspace_id = ? AND (ai.status IN ('active', 'idle', 'transport_dead') ${endedClause})
      ORDER BY ai.registered_at ASC
    `
    ).all(...(options.includeEnded ? [workspaceId, workspaceId, workspaceId] : [workspaceId])) as Array<AgentInstanceRow>
    return rows.map((row) => toAgentInstanceRecord(row, ttlMs))
  } else {
    const pool = adapter.requirePostgres()
    const result = await pool.query<AgentInstanceRow>(
      `
      SELECT ai.id, ai.workspace_id as "workspaceId", ai.family, ai.display_name as "displayName", ai.role_json as "roleJson",
             ai.session_id as "sessionId", ai.is_lead as "isLead", ai.lead_state as "leadState", ai.status, ai.model,
             to_char(ai.registered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "registeredAt",
             CASE WHEN ai.expires_at IS NULL THEN NULL ELSE to_char(ai.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END as "expiresAt",
             ai.exit_reason as "exit_reason", ai.metadata_json as "metadataJson",
             to_char(ai.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "agentUpdatedAt",
             s.pid as "sessionPid",
             CASE WHEN s.status = 'active' THEN to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END as "sessionUpdatedAt",
             CASE WHEN tb.id IS NOT NULL THEN 1 ELSE 0 END as "hasLiveTerminalBinding"
      FROM agent_instances ai
      LEFT JOIN sessions s ON s.id = ai.session_id
      LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id AND tb.status = 'live'
      WHERE ai.workspace_id = $1 AND (ai.status IN ('active', 'idle', 'transport_dead') ${endedClause})
      ORDER BY ai.registered_at ASC
      `,
      [workspaceId]
    )
    return result.rows.map((row) => toAgentInstanceRecord(row, ttlMs))
  }
}

/**
 * Recently expired agents, newest expiry first, ALL exit reasons. The idle report
 * reads this so an agent that just expired stays visible as a diagnostic instead of
 * vanishing from every roster surface at once (finding a50d34d3). Filtering to
 * involuntary reasons here was wrong: a deliberate rotate/replace exit is only safe
 * to hide when its replacement is actually visible, and on the live board an entire
 * 554(rotate) -> 560(bindings-replaced) chain vanished because both links were
 * filtered out (task b4b34f36). Visibility policy therefore lives in the caller,
 * which can see which replacements are live; this function just reports the rows.
 */
export async function listRecentlyExpiredAgentInstancesAsync(
  deps: AgentsServiceDeps,
  workspaceId: string,
  windowMs = 24 * 60 * 60 * 1000,
  limit = 15
): Promise<AgentInstanceRecord[]> {
  const adapter = deps.getAdapter()
  const ttlMs = deps.agentHeartbeatTtlMs() || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const threshold = new Date(Date.now() - windowMs).toISOString()
  if (adapter.engine === 'sqlite') {
    const rows = adapter.requireSqlite().prepare(
      `
      SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.display_name as displayName, ai.role_json as roleJson,
             ai.session_id as sessionId, ai.is_lead as isLead, ai.lead_state as leadState, ai.status, ai.model, ai.registered_at as registeredAt,
             ai.expires_at as expiresAt, ai.exit_reason as exit_reason, ai.metadata_json as metadataJson, ai.updated_at as agentUpdatedAt
      FROM agent_instances ai
      WHERE ai.workspace_id = ? AND ai.status = 'expired' AND ai.expires_at > ?
      ORDER BY ai.expires_at DESC
      LIMIT ?
    `
    ).all(workspaceId, threshold, limit) as Array<AgentInstanceRow>
    return rows.map((row) => toAgentInstanceRecord(row, ttlMs))
  }
  const pool = adapter.requirePostgres()
  const result = await pool.query<AgentInstanceRow>(
    `
    SELECT ai.id, ai.workspace_id as "workspaceId", ai.family, ai.display_name as "displayName", ai.role_json as "roleJson",
           ai.session_id as "sessionId", ai.is_lead as "isLead", ai.lead_state as "leadState", ai.status, ai.model,
           to_char(ai.registered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "registeredAt",
           CASE WHEN ai.expires_at IS NULL THEN NULL ELSE to_char(ai.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END as "expiresAt",
           ai.exit_reason as "exit_reason",
           ai.metadata_json as "metadataJson",
           to_char(ai.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "agentUpdatedAt"
    FROM agent_instances ai
    WHERE ai.workspace_id = $1 AND ai.status = 'expired' AND ai.expires_at > $2
    ORDER BY ai.expires_at DESC
    LIMIT $3
    `,
    [workspaceId, threshold, limit]
  )
  return result.rows.map((row) => toAgentInstanceRecord(row, ttlMs))
}

/**
 * Roster residue: rows whose status matches none of the enumerated states the
 * idle report already covers (active/idle/transport_dead via the registered
 * listing, recent 'expired' via the listing above). A row in an unknown or
 * future status must surface as not_reported rather than fall out of every
 * bucket (task b4b34f36 AC2).
 */
export async function listUnknownStatusAgentInstancesAsync(
  deps: AgentsServiceDeps,
  workspaceId: string,
  limit = 15
): Promise<AgentInstanceRecord[]> {
  const adapter = deps.getAdapter()
  const ttlMs = deps.agentHeartbeatTtlMs() || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  if (adapter.engine === 'sqlite') {
    const rows = adapter.requireSqlite().prepare(
      `
      SELECT ai.id, ai.workspace_id as workspaceId, ai.family, ai.display_name as displayName, ai.role_json as roleJson,
             ai.session_id as sessionId, ai.is_lead as isLead, ai.lead_state as leadState, ai.status, ai.model, ai.registered_at as registeredAt,
             ai.expires_at as expiresAt, ai.exit_reason as exit_reason, ai.metadata_json as metadataJson, ai.updated_at as agentUpdatedAt
      FROM agent_instances ai
      WHERE ai.workspace_id = ? AND ai.status NOT IN ('active', 'idle', 'transport_dead', 'expired')
      ORDER BY ai.updated_at DESC
      LIMIT ?
    `
    ).all(workspaceId, limit) as Array<AgentInstanceRow>
    return rows.map((row) => toAgentInstanceRecord(row, ttlMs))
  }
  const pool = adapter.requirePostgres()
  const result = await pool.query<AgentInstanceRow>(
    `
    SELECT ai.id, ai.workspace_id as "workspaceId", ai.family, ai.display_name as "displayName", ai.role_json as "roleJson",
           ai.session_id as "sessionId", ai.is_lead as "isLead", ai.lead_state as "leadState", ai.status, ai.model,
           to_char(ai.registered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "registeredAt",
           CASE WHEN ai.expires_at IS NULL THEN NULL ELSE to_char(ai.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END as "expiresAt",
           ai.exit_reason as "exit_reason",
           ai.metadata_json as "metadataJson",
           to_char(ai.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "agentUpdatedAt"
    FROM agent_instances ai
    WHERE ai.workspace_id = $1 AND ai.status NOT IN ('active', 'idle', 'transport_dead', 'expired')
    ORDER BY ai.updated_at DESC
    LIMIT $2
    `,
    [workspaceId, limit]
  )
  return result.rows.map((row) => toAgentInstanceRecord(row, ttlMs))
}

export async function listAgentInstancesAsync(deps: AgentsServiceDeps, workspaceId: string): Promise<AgentInstanceRecord[]> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    const rows = adapter.requireSqlite().prepare(`
      SELECT id, workspace_id as workspaceId, family, display_name as displayName, role_json as roleJson,
             session_id as sessionId, is_lead as isLead, lead_state as leadState, status,
             registered_at as registeredAt, expires_at as expiresAt, metadata_json as metadataJson
      FROM agent_instances
      WHERE workspace_id = ?
      ORDER BY registered_at ASC
    `).all(workspaceId) as AgentInstanceRow[]
    return rows.map(toAgentInstanceRecord)
  }
  const pool = adapter.requirePostgres()
  const result = await pool.query<AgentInstanceRow>(
    `
    SELECT id, workspace_id as "workspaceId", family, display_name as "displayName", role_json as "roleJson",
           session_id as "sessionId", is_lead as "isLead", lead_state as "leadState", status,
           to_char(registered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "registeredAt",
           CASE WHEN expires_at IS NULL THEN NULL ELSE to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END as "expiresAt",
           metadata_json as "metadataJson"
    FROM agent_instances
    WHERE workspace_id = $1
    ORDER BY registered_at ASC
    `,
    [workspaceId]
  )
  return result.rows.map(toAgentInstanceRecord)
}

export async function listActiveAgentInstancesBySessionAsync(deps: AgentsServiceDeps, workspaceId: string, sessionId: string): Promise<AgentInstanceRecord[]> {
  if (deps.getAdapter().engine === 'sqlite') {
    return listActiveAgentInstancesBySession(deps, workspaceId, sessionId)
  }
  const pool = deps.getAdapter().requirePostgres()
  const ttlMs = deps.agentHeartbeatTtlMs() || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const result = await pool.query<AgentInstanceRow>(
    `
    SELECT ai.id, ai.workspace_id as "workspaceId", ai.family, ai.display_name as "displayName", ai.role_json as "roleJson",
           ai.session_id as "sessionId", ai.is_lead as "isLead", ai.lead_state as "leadState", ai.status, ai.model,
           to_char(ai.registered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "registeredAt",
           CASE WHEN ai.expires_at IS NULL THEN NULL ELSE to_char(ai.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END as "expiresAt",
           ai.metadata_json as "metadataJson",
           to_char(ai.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "agentUpdatedAt",
           s.pid as "sessionPid",
           CASE WHEN s.status = 'active' THEN to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END as "sessionUpdatedAt"
    FROM agent_instances ai
    LEFT JOIN sessions s ON s.id = ai.session_id
    WHERE ai.workspace_id = $1 AND ai.session_id = $2 AND ai.status = 'active'
    ORDER BY ai.registered_at ASC
    `,
    [workspaceId, sessionId]
  )
  return result.rows.map((row) => toAgentInstanceRecord(row, ttlMs))
}

const RECOVERY_TASK_STATUSES_SQL = "('ready', 'in_progress', 'review_in_progress', 'qa_in_progress', 'blocked', 'changes_required', 'qa_failed', 'ready_for_review', 'ready_for_qa')"

// Read real outstanding assignments, never stale agent.metadata.taskId or bounded UI slices.
export async function listAgentRecoveryTasksAsync(deps: AgentsServiceDeps, listId: string): Promise<Map<string, string>> {
  const adapter = deps.getAdapter()
  const rows: Array<{ agentId: string; taskId: string }> = adapter.engine === 'sqlite'
    ? adapter.requireSqlite().prepare(`
        SELECT json_extract(metadata_json, '$.assignedAgentId') as agentId, MIN(id) as taskId
        FROM tasks WHERE list_id = ? AND status IN ${RECOVERY_TASK_STATUSES_SQL}
          AND json_extract(metadata_json, '$.assignedAgentId') IS NOT NULL
        GROUP BY json_extract(metadata_json, '$.assignedAgentId')
      `).all(listId) as Array<{ agentId: string; taskId: string }>
    : (await adapter.requirePostgres().query<{ agentId: string; taskId: string }>(`
        SELECT metadata_json::jsonb->>'assignedAgentId' as "agentId", MIN(id) as "taskId"
        FROM tasks WHERE list_id = $1 AND status IN ${RECOVERY_TASK_STATUSES_SQL}
          AND metadata_json::jsonb->>'assignedAgentId' IS NOT NULL
        GROUP BY metadata_json::jsonb->>'assignedAgentId'
      `, [listId])).rows
  return new Map(rows.map(row => [row.agentId, row.taskId]))
}
