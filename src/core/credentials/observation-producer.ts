import { currentCorePrincipal } from './execution-context.js'
import { PORTFOLIO_OBSERVATION_WRITE_SQL, writePortfolioObservations, type PortfolioObservationTarget } from './portfolio-observations.js'

export const OBSERVATION_TARGET_LIMIT = 1024
export const OBSERVATION_WORKSPACE_LIMIT = 256
export const OBSERVATION_ID_BYTES = 200
export const OBSERVATION_TICK_BUDGET_MS = 5000
interface TargetRow {
  workspaceId: string | null
  namespace: string | null
  agentId: string | null
  sessionId: string | null
  pid: number | null
  fieldsValid: boolean
  scopeValid: boolean
}
interface QueryResult { rows: unknown[]; rowCount: number | null }
interface ProducerClient {
  query(sql: string, values?: unknown[]): Promise<QueryResult>
  release(): void
}
export interface ObservationProducerPorts {
  engine: string
  isClosed(): boolean
  readMarker(): Promise<void>
  connect(): Promise<ProducerClient>
  probe(pid: number, signal: 0): unknown
  now(): number
  log(event: string, fields: { reason: string; rows: number; workspaceId?: string }): void
}
const bounded = (column: string) => `CASE WHEN octet_length(${column}) BETWEEN 1 AND ${OBSERVATION_ID_BYTES} THEN ${column} END`
// No raw metadata or oversized identifiers leave the server. Invalid candidates
// remain in the selected set as NULL/flags, allowing whole-scope refusal.
export const OBSERVATION_TARGET_SQL = `/* host_observation_targets */
SELECT ${bounded('w.id')} AS "workspaceId", ${bounded('w.namespace')} AS namespace,
 ${bounded('ai.id')} AS "agentId", ${bounded('ai.session_id')} AS "sessionId", CASE WHEN s.pid > 0 THEN s.pid END AS pid,
 COALESCE((octet_length(w.id) BETWEEN 1 AND 200 AND octet_length(w.namespace) BETWEEN 1 AND 200
  AND octet_length(ai.id) BETWEEN 1 AND 200 AND octet_length(ai.session_id) BETWEEN 1 AND 200 AND s.pid > 0), false) AS "fieldsValid",
 COALESCE((ai.metadata_json IS NULL OR (jsonb_typeof(codorq_try_jsonb(ai.metadata_json)) = 'object'
  AND (codorq_try_jsonb(ai.metadata_json)->'workspaceId' IS NULL OR (jsonb_typeof(codorq_try_jsonb(ai.metadata_json)->'workspaceId') = 'string' AND codorq_try_jsonb(ai.metadata_json)->>'workspaceId' = w.id))
  AND (codorq_try_jsonb(ai.metadata_json)->'namespace' IS NULL OR (jsonb_typeof(codorq_try_jsonb(ai.metadata_json)->'namespace') = 'string' AND codorq_try_jsonb(ai.metadata_json)->>'namespace' = w.namespace)))), false) AS "scopeValid"
FROM agent_instances ai JOIN sessions s ON s.id = ai.session_id AND s.agent_id = ai.id
 AND s.workspace_id = ai.workspace_id AND s.status = 'active'
JOIN workspaces w ON w.id = ai.workspace_id
WHERE ai.status = 'active' AND s.pid IS NOT NULL AND s.pid > 0
ORDER BY w.id, ai.id LIMIT 1025`

class ProducerStop extends Error {}
function validId(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) >= 1 && Buffer.byteLength(value) <= OBSERVATION_ID_BYTES
}

// Focused host maintenance step. No timer, filesystem, pool creation, default
// native probe or public options. Production supplies host-only adapters.
export async function runObservationProducer(ports: ObservationProducerPorts): Promise<void> {
  let started: number
  const log = (event: string, reason: string, rows = 0, workspaceId?: string) => {
    try { ports.log(event, { reason, rows, ...(workspaceId ? { workspaceId } : {}) }) } catch { /* logger cannot stop reaper */ }
  }
  const check = () => {
    if (ports.engine !== 'postgres' || ports.isClosed() || currentCorePrincipal()) throw new ProducerStop('closed_or_context')
    const now = ports.now()
    if (!Number.isFinite(now) || now - started >= OBSERVATION_TICK_BUDGET_MS || now < started) throw new ProducerStop('budget')
  }
  // Every transaction gets its own existing-service pool client. No ambient
  // transaction/pool query is borrowed; local timeouts expire on COMMIT/ROLLBACK.
  const transaction = async (readOnly: boolean, body: (client: ProducerClient) => Promise<QueryResult>) => {
    check()
    const client = await ports.connect()
    let active = false
    try {
      check()
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN')
      active = true
      check()
      await client.query("SET LOCAL statement_timeout = '1000ms'")
      check()
      const result = await body(client)
      check()
      await client.query('COMMIT')
      active = false
      check()
      return result
    } catch (error) {
      if (active) { try { await client.query('ROLLBACK') } catch { /* retain original error */ } }
      throw error
    } finally { client.release() }
  }
  try {
    if (ports.engine !== 'postgres' || ports.isClosed() || currentCorePrincipal()) return
    started = ports.now()
    check()
    try { await ports.readMarker() } catch (error) {
      check()
      if ((error as { code?: string })?.code === 'ENOENT') return
      log('observation_tick_refused', 'marker')
      return
    }
    check()
    const result = await transaction(true, client => client.query(OBSERVATION_TARGET_SQL))
    check()
    if (!Array.isArray(result.rows) || result.rowCount !== result.rows.length || result.rows.length > OBSERVATION_TARGET_LIMIT) {
      log('observation_tick_refused', 'count_or_overflow', Array.isArray(result.rows) ? result.rows.length : 0)
      return
    }
    const groups = new Map<string, { namespace?: string; targets: PortfolioObservationTarget[]; ids: Set<string>; rows: number; refused?: string }>()
    // Validate the whole selected universe before any probe or workspace write.
    for (const raw of result.rows) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { log('observation_tick_refused', 'malformed', result.rows.length); return }
      const row = raw as TargetRow
      if (!validId(row.workspaceId)) { log('observation_tick_refused', 'unknown_scope', result.rows.length); return }
      const group = groups.get(row.workspaceId) ?? { targets: [], ids: new Set<string>(), rows: 0 }
      groups.set(row.workspaceId, group)
      group.rows++
      if (group.rows > OBSERVATION_WORKSPACE_LIMIT) group.refused = 'overflow'
      if (typeof row.scopeValid !== 'boolean' || typeof row.fieldsValid !== 'boolean') {
        log('observation_tick_refused', 'malformed', result.rows.length); return
      }
      if (!row.scopeValid) group.refused = 'scope'
      if (!row.fieldsValid || !validId(row.namespace) || !validId(row.agentId) || !validId(row.sessionId) ||
        !Number.isSafeInteger(row.pid) || row.pid! <= 0) { group.refused = 'invalid_fields'; continue }
      if (group.namespace && group.namespace !== row.namespace || group.ids.has(row.agentId)) group.refused = 'scope'
      group.namespace = row.namespace
      group.ids.add(row.agentId)
      group.targets.push({ workspaceId: row.workspaceId, namespace: row.namespace, agentId: row.agentId, sessionId: row.sessionId, pid: row.pid! })
    }
    check()
    for (const [workspaceId, group] of groups) {
      check()
      if (group.refused) { log('observation_workspace_refused', group.refused, group.rows, workspaceId); continue }
      try {
        await writePortfolioObservations({ workspaceId, namespace: group.namespace! }, group.targets, {
          now: () => { check(); return ports.now() },
          probe: (pid, signal) => { check(); return ports.probe(pid, signal) },
          write: async observations => {
            check()
            await transaction(false, async client => {
              check()
              const written = await client.query(PORTFOLIO_OBSERVATION_WRITE_SQL, [JSON.stringify(observations)])
              check()
              return written
            })
            check()
          }
        })
        check()
      } catch (error) {
        if (error instanceof ProducerStop) throw error
        check()
        log('observation_workspace_refused', 'write_or_probe', group.rows, workspaceId)
      }
    }
  } catch (error) {
    log('observation_tick_refused', error instanceof ProducerStop ? error.message : 'query_or_gate')
  }
}
