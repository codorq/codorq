import type { AgentInstanceRecord, AgentInstanceRow } from '../agents-service.js'
import { queryCredentialAgentRoster, CREDENTIAL_ROSTER_MAX_ROWS } from './agent-roster-query.js'
import { currentCorePrincipal, corePrincipalActorView } from './execution-context.js'
import { CoreAuthError, type CorePrincipal } from './types.js'
import { presentCredentialAgentRecord } from './agent-record.js'
import { isFreshPortfolioObservation, type PortfolioObservation } from './portfolio-observations.js'

interface RosterRow extends Omit<AgentInstanceRow, 'exit_reason'> {
  exitReason: string | null
  scopeValid: boolean
  namespace: string
  sessionEvidence: 'none' | 'owned' | 'missing_or_foreign'
  sessionOwner: string | null
  sessionWorkspace: string | null
  sessionStatus: string | null
  observation: PortfolioObservation | null
}
type Selector = { kind: 'id'; id: string } | { kind: 'registered'; includeEnded?: boolean } |
  { kind: 'active'; includeHistoricalRoster?: boolean } | { kind: 'session'; sessionId: string }
const timestamp = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
// Trusted fixed fragments only. Every selector is a bound parameter; all four
// projections use the credential transaction and identical complete records.
export const CREDENTIAL_AGENT_ROSTER_SQL = `/* core_agent_roster */
SELECT ai.id, ai.workspace_id AS "workspaceId", ai.family, ai.display_name AS "displayName",
 ai.role_json AS "roleJson", ai.session_id AS "sessionId", ai.is_lead AS "isLead", ai.lead_state AS "leadState",
 ai.status, ai.model, ${timestamp('ai.registered_at')} AS "registeredAt", ${timestamp('ai.expires_at')} AS "expiresAt",
 ai.exit_reason AS "exitReason", ai.metadata_json AS "metadataJson", ${timestamp('ai.updated_at')} AS "agentUpdatedAt",
 s.pid AS "sessionPid", CASE WHEN s.status = 'active' THEN ${timestamp('s.updated_at')} END AS "sessionUpdatedAt",
 CASE WHEN (ai.session_id IS NULL OR s.id IS NOT NULL) AND EXISTS (SELECT 1 FROM terminal_bindings tb WHERE tb.agent_id = ai.id AND tb.status = 'live') THEN 1 ELSE 0 END AS "hasLiveTerminalBinding",
 (ai.metadata_json IS NULL OR (jsonb_typeof(codorq_try_jsonb(ai.metadata_json)) = 'object'
  AND (codorq_try_jsonb(ai.metadata_json)->'workspaceId' IS NULL OR (jsonb_typeof(codorq_try_jsonb(ai.metadata_json)->'workspaceId') = 'string' AND codorq_try_jsonb(ai.metadata_json)->>'workspaceId' = $1))
  AND (codorq_try_jsonb(ai.metadata_json)->'namespace' IS NULL OR (jsonb_typeof(codorq_try_jsonb(ai.metadata_json)->'namespace') = 'string' AND codorq_try_jsonb(ai.metadata_json)->>'namespace' = $2)))) AS "scopeValid",
 w.namespace, CASE WHEN ai.session_id IS NULL THEN 'none' WHEN s.id IS NOT NULL THEN 'owned' ELSE 'missing_or_foreign' END AS "sessionEvidence", s.agent_id AS "sessionOwner", s.workspace_id AS "sessionWorkspace", s.status AS "sessionStatus",
 CASE WHEN o.agent_id IS NOT NULL THEN jsonb_build_object('agentId', o.agent_id, 'sessionId', o.session_id,
  'pid', o.pid, 'workspaceId', o.workspace_id, 'namespace', o.namespace, 'result', o.result,
  'observedAt', extract(epoch FROM o.observed_at) * 1000) END AS observation
FROM agent_instances ai JOIN workspaces w ON w.id = ai.workspace_id AND w.namespace = $2
LEFT JOIN sessions s ON s.id = ai.session_id AND s.agent_id = ai.id AND s.workspace_id = ai.workspace_id
LEFT JOIN core_portfolio_observations o ON o.agent_id = ai.id AND o.session_id = ai.session_id
 AND o.pid = s.pid AND o.workspace_id = $1 AND o.namespace = $2
WHERE ai.workspace_id = $1 AND (
 ($3 = 'id' AND ai.id = $4) OR
 ($3 = 'active' AND ai.status = 'active') OR
 ($3 = 'session' AND ai.status = 'active' AND ai.session_id = $4) OR
 ($3 = 'registered' AND (ai.status IN ('active', 'idle', 'transport_dead') OR
  ($5::boolean AND ai.status = 'expired' AND (w.lead_agent_id = ai.id OR EXISTS (
   SELECT 1 FROM tasks t WHERE t.list_id = w.namespace || '::workspace-' || w.id
    AND codorq_try_jsonb(t.metadata_json)->>'assignedAgentId' = ai.id
    AND t.status IN ('ready','in_progress','review_in_progress','qa_in_progress','blocked','changes_required','qa_failed','ready_for_review','ready_for_qa')
  )))))
) ORDER BY ai.registered_at ASC`

function deny(): never { throw new CoreAuthError('policy_denied') }
function assertPrincipal(principal: CorePrincipal, workspaceId: string) {
  if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  if (workspaceId !== principal.actor.workspaceId) throw new CoreAuthError('scope_denied')
}

export function decodeCredentialAgentRoster(rows: readonly RosterRow[], principal: CorePrincipal,
  selector: Selector, now: number, ttlMs: number): AgentInstanceRecord[] {
  if (!Array.isArray(rows) || !Number.isFinite(now) || !Number.isFinite(ttlMs) || ttlMs <= 0 || rows.length > CREDENTIAL_ROSTER_MAX_ROWS) deny()
  const ids = new Set<string>()
  return rows.map(row => {
    if (!row || typeof row.id !== 'string' || !row.id || ids.has(row.id) || row.scopeValid !== true ||
      row.workspaceId !== principal.actor.workspaceId || row.namespace !== principal.actor.namespace ||
      !['active', 'idle', 'expired', 'transport_dead'].includes(row.status) ||
      typeof row.family !== 'string' || typeof row.displayName !== 'string' || typeof row.roleJson !== 'string' ||
      typeof row.registeredAt !== 'string' || !Number.isFinite(Date.parse(row.registeredAt)) ||
      ![0, 1, false, true].includes(row.isLead as number) || ![0, 1].includes(row.hasLiveTerminalBinding as number) ||
      (row.sessionPid !== null && (!Number.isSafeInteger(row.sessionPid) || (row.sessionPid as number) < 0))) deny()
    for (const value of [row.model, row.metadataJson, row.exitReason, row.sessionId, row.sessionOwner, row.sessionWorkspace, row.sessionStatus]) {
      if (value !== null && typeof value !== 'string') deny()
    }
    for (const value of [row.expiresAt, row.agentUpdatedAt, row.sessionUpdatedAt]) {
      if (value !== null && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) deny()
    }
    if (row.leadState !== null && !['provisional', 'locked', 'stale_locked'].includes(row.leadState)) deny()
    if (selector.kind === 'registered' && !selector.includeEnded && row.status === 'expired') deny()
    ids.add(row.id)
    const ownedSession = row.sessionEvidence === 'owned'
    const historicalForeign = row.sessionEvidence === 'missing_or_foreign'
    if (ownedSession) {
      if (!row.sessionId || row.sessionOwner !== row.id || row.sessionWorkspace !== row.workspaceId || !row.sessionStatus) deny()
    } else {
      if (row.sessionEvidence !== 'none' && !historicalForeign ||
        (row.sessionEvidence === 'none' ? row.sessionId !== null : !row.sessionId) ||
        row.sessionOwner !== null || row.sessionWorkspace !== null || row.sessionStatus !== null ||
        row.sessionPid !== null || row.sessionUpdatedAt !== null || row.observation !== null ||
        historicalForeign && (row.hasLiveTerminalBinding !== 0 || row.status === 'active' || row.id === principal.actor.agentId)) deny()
    }
    if (selector.kind === 'id' && row.id !== selector.id || selector.kind === 'session' && row.sessionId !== selector.sessionId ||
      (selector.kind === 'active' || selector.kind === 'session') && row.status !== 'active') deny()
    if (row.id === principal.actor.agentId && (row.sessionId !== principal.actor.runtimeSessionId || row.family !== principal.actor.family)) deny()
    // Malformed persisted JSON refuses the complete read rather than producing a
    // plausible record with silently dropped roles or metadata.
    try {
      if (!Array.isArray(JSON.parse(row.roleJson))) deny()
      if (row.metadataJson !== null) {
        const metadata = JSON.parse(row.metadataJson)
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) deny()
      }
    } catch { deny() }
    const binding = row.hasLiveTerminalBinding === 1
    const heartbeat = !!row.sessionUpdatedAt && Number.isFinite(Date.parse(row.sessionUpdatedAt)) &&
      Date.parse(row.sessionUpdatedAt) > now - ttlMs
    const positivePid = typeof row.sessionPid === 'number' && row.sessionPid > 0
    const observed = positivePid && !!row.sessionId && isFreshPortfolioObservation(row.observation, {
      agentId: row.id, sessionId: row.sessionId, pid: row.sessionPid!, workspaceId: row.workspaceId, namespace: row.namespace
    }, now)
    const signal: AgentInstanceRecord['livenessSignal'] = positivePid
      ? observed ? 'pid' : binding ? 'stale_binding' : 'stale'
      : heartbeat ? 'heartbeat' : binding ? 'stale_binding' : 'stale'
    const isLive = !historicalForeign && row.status !== 'expired' && (positivePid ? observed || binding : heartbeat || binding)
    return corePrincipalActorView(principal, presentCredentialAgentRecord({ ...row, exit_reason: row.exitReason }, { isLive, livenessSignal: historicalForeign ? 'stale' : signal }))!
  }).filter((record, index) => {
    if (selector.kind !== 'active' || selector.includeHistoricalRoster === true) return true
    const row = rows[index]
    // Membership follows legacy evidence (recorded owned PID or both TTL
    // timestamps/binding). Fresh observations affect isLive, never membership.
    const freshAgent = !!row.agentUpdatedAt && Date.parse(row.agentUpdatedAt) > now - ttlMs
    const freshSession = !!row.sessionUpdatedAt && Date.parse(row.sessionUpdatedAt) > now - ttlMs
    return row.hasLiveTerminalBinding === 1 || row.sessionStatus === 'active' &&
      (row.sessionPid !== null || freshSession && freshAgent)
  })
}

async function read(principal: CorePrincipal, workspaceId: string, selector: Selector, ttlMs: number) {
  assertPrincipal(principal, workspaceId)
  try {
    const rows = await queryCredentialAgentRoster<RosterRow>(CREDENTIAL_AGENT_ROSTER_SQL,
      [workspaceId, principal.actor.namespace, selector.kind, selector.kind === 'id' ? selector.id : selector.kind === 'session' ? selector.sessionId : null,
        selector.kind === 'registered' && selector.includeEnded === true])
    assertPrincipal(principal, workspaceId)
    return decodeCredentialAgentRoster(rows, principal, selector, Date.now(), ttlMs)
  } catch (error) {
    if (error instanceof CoreAuthError) throw error
    throw new CoreAuthError('policy_denied')
  }
}
export function credentialAgentReaders(principal: CorePrincipal, ttlMs: number) {
  return {
    getAgentInstanceByIdAsync: async (id: string) => {
      if (typeof id !== 'string' || !id) deny()
      const records = await read(principal, principal.actor.workspaceId, { kind: 'id', id }, ttlMs)
      if (records.length > 1) deny()
      return records[0] ?? null
    },
    listRegisteredAgentsAsync: (workspaceId: string, options: { includeEnded?: boolean } = {}) =>
      read(principal, workspaceId, { kind: 'registered', includeEnded: options.includeEnded }, ttlMs),
    listActiveAgentInstancesAsync: (workspaceId: string, options: { includeHistoricalRoster?: boolean } = {}) =>
      read(principal, workspaceId, { kind: 'active', includeHistoricalRoster: options.includeHistoricalRoster }, ttlMs),
    listActiveAgentInstancesBySessionAsync: (workspaceId: string, sessionId: string) => {
      if (typeof sessionId !== 'string' || !sessionId) deny()
      return read(principal, workspaceId, { kind: 'session', sessionId }, ttlMs)
    }
  }
}
