import { currentPostgresTransactionQuery } from '../../db/postgres-transaction-context.js'
import { currentCorePrincipal } from './execution-context.js'
import { CoreAuthError } from './types.js'

export const CORE_QUERY_MAX_ROWS = 256
export const CORE_QUERY_MAX_BYTES = 128 * 1024
export const CORE_QUERY_TIMEOUT_MS = 1000

export class CoreQueryLimitError extends CoreAuthError {
  constructor(kind: 'collection' | 'graph' | 'events' = 'collection') {
    super('policy_denied')
    this.message = kind === 'graph'
      ? 'core_query_limit: graph exceeds bounded read limits; use task_get or task_list_by_status for narrower task reads'
      : kind === 'events' ? 'core_query_limit: event feed exceeds bounded read limits; reduce eventsLimit where supported'
      : 'core_query_limit: use a supported taskId/status filter or smaller limit'
  }
}

// Only trusted, static SQL/projection names enter here. Data and selectors stay
// bound parameters. Use the exact credential client, never a detached pool.
export async function boundedCorePostgresRows<T>(sql: string, args: unknown[], columns: readonly string[]): Promise<T[]> {
  const principal = currentCorePrincipal()
  if (!principal || !columns.length || columns.length > 64 || columns.some(name => !/^[A-Za-z][A-Za-z0-9]*$/.test(name))) throw new CoreAuthError('policy_denied')
  const query = currentPostgresTransactionQuery()
  // Narrow monotonically for the remainder of this transaction. Restoring a
  // larger timeout could race another bounded read on the same SQL connection.
  const timeout = await query(`SELECT set_config('statement_timeout',
    (CASE WHEN setting::bigint = 0 THEN ${CORE_QUERY_TIMEOUT_MS} ELSE LEAST(setting::bigint, ${CORE_QUERY_TIMEOUT_MS}) END)::text || 'ms', true) AS configured,
    (CASE WHEN setting::bigint = 0 THEN ${CORE_QUERY_TIMEOUT_MS} ELSE LEAST(setting::bigint, ${CORE_QUERY_TIMEOUT_MS}) END)::text AS configured_ms
    FROM pg_settings WHERE name = 'statement_timeout'`)
  const milliseconds = Number(timeout.rows[0]?.configured_ms)
  if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  if (timeout.rows.length !== 1 || !Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > CORE_QUERY_TIMEOUT_MS) throw new CoreAuthError('policy_denied')

  // Six output bytes cover each raw UTF-8 byte even under JSON escaping. The
  // fixed projection overhead also covers nulls, keys, separators and braces.
  const overhead = 3 + columns.reduce((total, name) => total + Buffer.byteLength(JSON.stringify(name)) + 8, 0)
  const rawBytes = columns.map(name => `COALESCE(octet_length(c."${name}"::text)::bigint, 0)`).join(' + ')
  let result
  try {
    result = await query(`WITH core_rows AS MATERIALIZED (
      SELECT core_source.*, row_number() OVER () AS __core_order FROM (${sql}) core_source LIMIT ${CORE_QUERY_MAX_ROWS + 1}
    ), core_budget AS (
      SELECT count(*) AS row_count, COALESCE(sum(6 * (${rawBytes}) + ${overhead}), 0) AS byte_count FROM core_rows c
    ) SELECT row_count::text, byte_count::text,
      CASE WHEN row_count <= ${CORE_QUERY_MAX_ROWS} AND byte_count <= ${CORE_QUERY_MAX_BYTES}
        THEN COALESCE((SELECT json_agg(to_jsonb(c) - '__core_order' ORDER BY c.__core_order) FROM core_rows c), '[]'::json)
        ELSE NULL END AS payload FROM core_budget`, args)
  } catch (error) {
    if ((error as { code?: string })?.code === '57014') throw new CoreQueryLimitError()
    throw error
  }
  if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  const row = result.rows[0]
  const count = Number(row?.row_count)
  const bytes = Number(row?.byte_count)
  if (result.rows.length !== 1 || !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(bytes) || bytes < 0) throw new CoreAuthError('policy_denied')
  if (count > CORE_QUERY_MAX_ROWS || bytes > CORE_QUERY_MAX_BYTES) throw new CoreQueryLimitError()
  if (!Array.isArray(row.payload) || row.payload.length !== count || Buffer.byteLength(JSON.stringify(row.payload)) > CORE_QUERY_MAX_BYTES) throw new CoreAuthError('policy_denied')
  return row.payload as T[]
}
