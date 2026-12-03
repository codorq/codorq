import { PostgresCredentialTransaction } from './postgres-store.js'
import { CoreAuthError, type CredentialTransaction } from './types.js'
import { CORE_QUERY_TIMEOUT_MS } from './bounded-query.js'
import type { ScopedTarget } from './tool-policy.js'

export const CORE_TARGET_MAX_SCOPE_BYTES = 8192

// SQL computes only the ownership verdict. Unrelated object content must not be
// returned to the host just to check two scope hints. CASE guards malformed,
// null and non-object JSON before extraction; missing hints remain valid.
function scopeMetadata(alias: 'a' | 't' | 'l'): string {
  const json = `${alias}.metadata_json::json`
  const hint = (key: 'workspaceId' | 'namespace', column: 'id' | 'namespace') => `(
    ${json} -> '${key}' IS NULL OR CASE WHEN json_typeof(${json} -> '${key}') = 'string'
      THEN ${json} ->> '${key}' = w.${column} ELSE false END)`
  return `(CASE WHEN ${alias}.metadata_json IS NULL THEN true
    WHEN ${alias}.metadata_json IS JSON OBJECT THEN ${hint('workspaceId', 'id')} AND ${hint('namespace', 'namespace')}
    ELSE false END)`
}

// Runs during authorization, BEFORE withCoreExecution. Use only the supplied
// credential transaction; no ambient principal or detached pool is a substitute.
export async function resolveCorePostgresTarget(transaction: CredentialTransaction, kind: string, id: string): Promise<ScopedTarget | null> {
  if (!(transaction instanceof PostgresCredentialTransaction) || typeof id !== 'string' || !id) throw new CoreAuthError('scope_denied')
  const withinBudget = `(octet_length(w.id)::bigint + octet_length(w.namespace)::bigint <= ${CORE_TARGET_MAX_SCOPE_BYTES})`
  const projection = (valid: string) => `CASE WHEN ${withinBudget} THEN w.id END AS workspace_id,
    CASE WHEN ${withinBudget} THEN w.namespace END AS namespace, (${valid}) AS metadata_scope_valid`
  let sql: string
  if (kind === 'agent') {
    sql = `SELECT ${projection(scopeMetadata('a'))} FROM agent_instances a
      JOIN workspaces w ON w.id = a.workspace_id WHERE a.id = $1 LIMIT 2 FOR SHARE OF a, w`
  } else if (kind === 'list') {
    sql = `SELECT ${projection(scopeMetadata('l'))} FROM task_lists l
      JOIN workspaces w ON l.id = w.namespace || '::workspace-' || w.id WHERE l.id = $1 LIMIT 2 FOR SHARE OF l, w`
  } else if (kind === 'task' || kind === 'summary' || kind === 'finding') {
    const finding = kind === 'finding'
    sql = `SELECT ${projection(`${scopeMetadata('t')} AND ${scopeMetadata('l')}`)}
      FROM tasks t JOIN task_lists l ON l.id = t.list_id
      JOIN workspaces w ON l.id = w.namespace || '::workspace-' || w.id
      ${finding ? 'JOIN review_findings f ON f.task_id = t.id AND f.workspace_id = w.id' : ''}
      WHERE ${finding ? 'f' : 't'}.id = $1 LIMIT 2 FOR SHARE OF t, l, w${finding ? ', f' : ''}`
  } else throw new CoreAuthError('scope_denied')
  let rows: Record<string, unknown>[]
  try {
    // Narrow monotonically on the same locked client. Scope proof must not
    // parse/sort unbounded data indefinitely before the execution read guards.
    const timeout = await transaction.query(`SELECT set_config('statement_timeout',
      (CASE WHEN setting::bigint = 0 THEN ${CORE_QUERY_TIMEOUT_MS} ELSE LEAST(setting::bigint, ${CORE_QUERY_TIMEOUT_MS}) END)::text || 'ms', true) AS configured,
      (CASE WHEN setting::bigint = 0 THEN ${CORE_QUERY_TIMEOUT_MS} ELSE LEAST(setting::bigint, ${CORE_QUERY_TIMEOUT_MS}) END)::text AS configured_ms
      FROM pg_settings WHERE name = 'statement_timeout'`)
    const milliseconds = Number(timeout.rows[0]?.configured_ms)
    if (timeout.rows.length !== 1 || !Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > CORE_QUERY_TIMEOUT_MS) throw new CoreAuthError('policy_denied')
    rows = (await transaction.query(sql, [id])).rows
  } catch (error) {
    if ((error as { code?: string })?.code === '57014') throw new CoreAuthError('policy_denied')
    throw error
  }
  // Two bounded rows are enough to reject ambiguous relational ownership. The
  // two scope strings together are <=8KiB per row, before JSON client escaping.
  if (rows.length !== 1) return null
  const row = rows[0]
  if (typeof row.workspace_id !== 'string' || typeof row.namespace !== 'string' || row.metadata_scope_valid !== true ||
    Buffer.byteLength(row.workspace_id) + Buffer.byteLength(row.namespace) > CORE_TARGET_MAX_SCOPE_BYTES) throw new CoreAuthError('scope_denied')
  return { workspaceId: row.workspace_id, namespace: row.namespace }
}
