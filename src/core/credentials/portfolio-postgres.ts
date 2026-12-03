import { queryCredentialPortfolioSnapshot, PORTFOLIO_SNAPSHOT_DECODED_BYTES } from './portfolio-snapshot-query.js'
import { isFreshPortfolioObservation, type PortfolioObservation } from './portfolio-observations.js'
import { currentCorePrincipal } from './execution-context.js'
import { CoreAuthError } from './types.js'
import { isDependencySatisfied } from '../dependency-satisfaction.js'
import { TaskStatusSchema } from '../../tasks/status.js'
import {
  CREDENTIAL_PORTFOLIO_MAX_TASKS,
  type CredentialPortfolioReader,
  type CredentialPortfolioRow,
  type CredentialPortfolioScope,
  type CredentialPortfolioSnapshot
} from './portfolio-facts.js'

const MAX_EDGES = 65536
const MAX_ROSTER = 256
const MAX_PACKET_BYTES = PORTFOLIO_SNAPSHOT_DECODED_BYTES

function scopeSql(alias: string): string {
  const json = `codorq_try_jsonb(${alias}.metadata_json)`
  return `(${alias}.metadata_json IS NULL OR (jsonb_typeof(${json}) = 'object' AND
    (${json}->'workspaceId' IS NULL OR (jsonb_typeof(${json}->'workspaceId') = 'string' AND ${json}->>'workspaceId' = $2)) AND
    (${json}->'namespace' IS NULL OR (jsonb_typeof(${json}->'namespace') = 'string' AND ${json}->>'namespace' = $3))))`
}

// A single SQL statement owns task/edge/roster snapshot consistency even when
// the outer authenticated transaction is READ COMMITTED. No offset SQL scans.
export const CREDENTIAL_PORTFOLIO_SNAPSHOT_SQL = `/* core_portfolio_snapshot */
  WITH target AS MATERIALIZED (
    SELECT l.id FROM task_lists l JOIN workspaces w ON l.id = w.namespace || '::workspace-' || w.id
    WHERE l.id = $1 AND w.id = $2 AND w.namespace = $3 AND ${scopeSql('l')}
  ), selected AS MATERIALIZED (
    SELECT t.id, t.list_id AS "listId", t.title, t.status, t.priority,
      to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
      t.metadata_json IS NOT NULL AS "metadataPresent", ${scopeSql('t')} AS "scopeValid",
      CASE WHEN ${scopeSql('t')} THEN
        jsonb_build_object(
          'parentSummaryTaskId', codorq_try_jsonb(t.metadata_json)->'parentSummaryTaskId',
          'summaryTaskId', codorq_try_jsonb(t.metadata_json)->'summaryTaskId',
          'parentTaskId', codorq_try_jsonb(t.metadata_json)->'parentTaskId',
          'isSummaryTask', codorq_try_jsonb(t.metadata_json)->'isSummaryTask',
          'assignedAgentId', codorq_try_jsonb(t.metadata_json)->'assignedAgentId',
          'delivery', CASE WHEN codorq_try_jsonb(t.metadata_json)->'delivery' IS NULL
            OR codorq_try_jsonb(t.metadata_json)->'delivery' IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '\"\"'::jsonb)
            THEN false ELSE true END,
          'backlogDecision', CASE WHEN jsonb_typeof(codorq_try_jsonb(t.metadata_json)->'backlogDecision') = 'object'
            THEN jsonb_build_object('outcome', codorq_try_jsonb(t.metadata_json)#>'{backlogDecision,outcome}') END,
          'portfolio', CASE WHEN jsonb_typeof(codorq_try_jsonb(t.metadata_json)->'portfolio') = 'object'
            THEN jsonb_build_object('lane', codorq_try_jsonb(t.metadata_json)#>'{portfolio,lane}') END,
          'staleAssignmentEscalation', CASE WHEN jsonb_typeof(codorq_try_jsonb(t.metadata_json)->'staleAssignmentEscalation') = 'object'
            THEN jsonb_build_object('reason', codorq_try_jsonb(t.metadata_json)#>'{staleAssignmentEscalation,reason}',
              'disposition', codorq_try_jsonb(t.metadata_json)#>'{staleAssignmentEscalation,disposition}') END) ELSE '{}'::jsonb END AS metadata
    FROM tasks t JOIN target ON target.id = t.list_id ORDER BY t.id LIMIT ${CREDENTIAL_PORTFOLIO_MAX_TASKS + 1}
  ), edges AS MATERIALIZED (
    SELECT d.task_id AS "taskId", d.depends_on_task_id AS "parentId", d.dep_type AS "depType", p.status,
      (p.id IS NOT NULL AND ${scopeSql('p')}) AS "scopeValid",
      CASE WHEN d.dep_type = 'source_integrated' AND p.status = 'tested' AND ${scopeSql('p')}
        THEN jsonb_build_object('sourceIntegration', codorq_try_jsonb(p.metadata_json)->'sourceIntegration',
          'acceptedCandidate', codorq_try_jsonb(p.metadata_json)->'acceptedCandidate') ELSE '{}'::jsonb END AS metadata
    FROM task_dependencies d JOIN selected t ON t.id = d.task_id
    LEFT JOIN tasks p ON p.id = d.depends_on_task_id AND p.list_id = t."listId"
    ORDER BY d.task_id, d.depends_on_task_id LIMIT ${MAX_EDGES + 1}
  ), roster AS MATERIALIZED (
    SELECT ai.id, ai.status, ${scopeSql('ai')} AS "scopeValid", s.pid AS "sessionPid", ai.session_id AS "sessionId",
      CASE WHEN o.agent_id IS NOT NULL THEN jsonb_build_object(
        'agentId', o.agent_id, 'sessionId', o.session_id, 'pid', o.pid,
        'workspaceId', o.workspace_id, 'namespace', o.namespace, 'result', o.result,
        'observedAt', extract(epoch FROM o.observed_at) * 1000) END AS observation,
      CASE WHEN s.status = 'active' THEN s.updated_at END AS "sessionUpdatedAt",
      EXISTS (SELECT 1 FROM terminal_bindings tb WHERE tb.agent_id = ai.id AND tb.status = 'live') AS "hasLiveTerminalBinding"
    FROM agent_instances ai LEFT JOIN sessions s ON s.id = ai.session_id AND s.agent_id = ai.id AND s.workspace_id = ai.workspace_id
    LEFT JOIN core_portfolio_observations o ON o.agent_id = ai.id AND o.session_id = ai.session_id
      AND o.pid = s.pid AND o.workspace_id = $2 AND o.namespace = $3
    WHERE ai.workspace_id = $2 AND ai.status = 'active' ORDER BY ai.id LIMIT ${MAX_ROSTER + 1}
  ) SELECT (SELECT count(*) FROM target)::int AS "targetCount",
    (SELECT count(*) FROM selected)::int AS "taskCount",
    (SELECT count(*) FROM edges)::int AS "edgeCount",
    (SELECT count(*) FROM roster)::int AS "rosterCount",
    COALESCE((SELECT json_agg(t ORDER BY t.id) FROM selected t), '[]'::json) AS tasks,
    COALESCE((SELECT json_agg(d) FROM edges d), '[]'::json) AS edges,
    COALESCE((SELECT json_agg(a ORDER BY a.id) FROM roster a), '[]'::json) AS roster`

interface TaskProjection extends Omit<CredentialPortfolioRow, 'unsatisfiedDependencyCount'> {
  metadataPresent: boolean
  scopeValid: boolean
}
interface EdgeProjection {
  taskId: string
  parentId: string
  depType: string
  status: string
  scopeValid: boolean
  metadata?: Record<string, unknown>
}
interface RosterProjection {
  id: string
  status: string
  scopeValid: boolean
  sessionId?: string | null
  observation?: PortfolioObservation | null
  sessionPid: number | null
  sessionUpdatedAt: string | null
  hasLiveTerminalBinding: boolean
}
export interface CredentialPortfolioPacket {
  targetCount: number
  taskCount: number
  edgeCount: number
  rosterCount: number
  tasks: TaskProjection[]
  edges: EdgeProjection[]
  roster: RosterProjection[]
}

// Pure decoder is separately injectable/testable. No native PID probe is ever
// substituted by a stale heartbeat or a guessed boolean.
export function decodeCredentialPortfolioPacket(packet: CredentialPortfolioPacket, scope: CredentialPortfolioScope, now: number, ttlMs: number) {
  try { return decodePortfolioPacket(packet, scope, now, ttlMs) } catch (error) {
    if (error instanceof CoreAuthError) throw error
    throw new CoreAuthError('policy_denied')
  }
}

function decodePortfolioPacket(packet: CredentialPortfolioPacket, scope: CredentialPortfolioScope, now: number, ttlMs: number) {
  const deny = (): never => { throw new CoreAuthError('policy_denied') }
  if (!Number.isFinite(now) || !Number.isFinite(ttlMs) || ttlMs <= 0 || packet.targetCount !== 1 ||
    !Array.isArray(packet.tasks) || !Array.isArray(packet.edges) || !Array.isArray(packet.roster) ||
    packet.taskCount !== packet.tasks.length || packet.edgeCount !== packet.edges.length || packet.rosterCount !== packet.roster.length ||
    packet.taskCount > CREDENTIAL_PORTFOLIO_MAX_TASKS || packet.edgeCount > MAX_EDGES || packet.rosterCount > MAX_ROSTER ||
    Buffer.byteLength(JSON.stringify(packet)) > MAX_PACKET_BYTES) deny()
  const ids = new Set(packet.tasks.map(t => t.id))
  if (ids.size !== packet.tasks.length) deny()
  const blocked = new Map([...ids].map(id => [id, 0]))
  for (const edge of packet.edges) {
    if (!ids.has(edge.taskId) || !ids.has(edge.parentId) || edge.scopeValid !== true) deny()
    if (!isDependencySatisfied(edge.depType, { status: TaskStatusSchema.parse(edge.status), metadata: edge.metadata })) {
      blocked.set(edge.taskId, blocked.get(edge.taskId)! + 1)
    }
  }
  const rosterIds = new Set<string>()
  const roster = packet.roster.map(agent => {
    if (!agent.id || rosterIds.has(agent.id) || agent.scopeValid !== true || agent.status !== 'active' ||
      typeof agent.hasLiveTerminalBinding !== 'boolean') deny()
    rosterIds.add(agent.id)
    if (typeof agent.sessionPid === 'number' && agent.sessionPid > 0) {
      const observed = typeof agent.sessionId === 'string' && isFreshPortfolioObservation(agent.observation, {
        agentId: agent.id, sessionId: agent.sessionId, pid: agent.sessionPid,
        workspaceId: scope.workspaceId, namespace: scope.namespace
      }, now)
      return { id: agent.id, status: agent.status, isLive: observed || agent.hasLiveTerminalBinding }
    }
    const recent = agent.sessionUpdatedAt !== null && new Date(agent.sessionUpdatedAt).getTime() > now - ttlMs
    return { id: agent.id, status: agent.status, isLive: recent || agent.hasLiveTerminalBinding }
  })
  const rows: CredentialPortfolioRow[] = packet.tasks.map(task => {
    if (!task.id || task.listId !== scope.listId || task.scopeValid !== true || typeof task.metadataPresent !== 'boolean') deny()
    const { metadataPresent, scopeValid: _valid, ...row } = task
    return { ...row, status: TaskStatusSchema.parse(task.status),
      metadata: metadataPresent ? (task.metadata ?? {}) : undefined,
      unsatisfiedDependencyCount: blocked.get(task.id)! }
  })
  return { rows, roster }
}

export function createCredentialPortfolioPostgresReader(options: { now?: () => number; ttlMs: number }): CredentialPortfolioReader {
  const principal = currentCorePrincipal()
  if (!principal) throw new CoreAuthError('authentication_required')
  let state: { snapshot: CredentialPortfolioSnapshot; rows: CredentialPortfolioRow[] } | undefined
  const assertPrincipal = () => {
    if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  }
  return {
    async snapshot(scope) {
      assertPrincipal()
      if (state || scope.workspaceId !== principal.actor.workspaceId || scope.namespace !== principal.actor.namespace ||
        scope.listId !== `${scope.namespace}::workspace-${scope.workspaceId}`) throw new CoreAuthError('scope_denied')
      const packet = await queryCredentialPortfolioSnapshot<CredentialPortfolioPacket>(CREDENTIAL_PORTFOLIO_SNAPSHOT_SQL,
        [scope.listId, scope.workspaceId, scope.namespace])
      assertPrincipal()
      const decoded = decodeCredentialPortfolioPacket(packet, scope, (options.now ?? Date.now)(), options.ttlMs)
      const snapshot = { ...scope, snapshotId: 'credential-portfolio-statement', taskCount: decoded.rows.length, roster: decoded.roster }
      state = { snapshot, rows: decoded.rows }
      return snapshot
    },
    async page(snapshot, offset, limit) {
      assertPrincipal()
      if (!state || snapshot !== state.snapshot || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new CoreAuthError('policy_denied')
      return { snapshotId: snapshot.snapshotId, offset, rows: state.rows.slice(offset, offset + limit) }
    }
  }
}
