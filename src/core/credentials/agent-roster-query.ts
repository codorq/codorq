import { currentPostgresTransactionQuery } from '../../db/postgres-transaction-context.js'
import { currentCorePrincipal } from './execution-context.js'
import { CoreAuthError } from './types.js'

// Closed credential-roster-only budget. No generic/portfolio budget or public
// option changes. The caller supplies only the trusted fixed roster projection.
export const CREDENTIAL_ROSTER_MAX_ROWS = 256
export const CREDENTIAL_ROSTER_DECODED_BYTES = 1024 * 1024
export const CREDENTIAL_ROSTER_ESCAPED_BYTES = 6 * 1024 * 1024
const TIMEOUT_MS = 1000

export async function queryCredentialAgentRoster<T>(sql: string, args: unknown[]): Promise<T[]> {
  const principal = currentCorePrincipal()
  if (!principal) throw new CoreAuthError('authentication_required')
  const assertPrincipal = () => {
    if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  }
  const deny = (): never => { throw new CoreAuthError('policy_denied') }
  try {
    const query = currentPostgresTransactionQuery()
    const timeout = await query(`SELECT set_config('statement_timeout',
      (CASE WHEN setting::bigint = 0 THEN ${TIMEOUT_MS} ELSE LEAST(setting::bigint, ${TIMEOUT_MS}) END)::text || 'ms', true) AS configured,
      (CASE WHEN setting::bigint = 0 THEN ${TIMEOUT_MS} ELSE LEAST(setting::bigint, ${TIMEOUT_MS}) END)::text AS configured_ms
      FROM pg_settings WHERE name = 'statement_timeout'`)
    assertPrincipal()
    const milliseconds = Number(timeout.rows[0]?.configured_ms)
    if (timeout.rows.length !== 1 || !Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > TIMEOUT_MS) deny()
    // Count the complete bounded candidate set before membership filtering.
    // JSONB text bytes include full keys/metadata escaping; commas/brackets are
    // charged separately. Six times that bound covers escaped transfer bytes.
    const result = await query(`WITH roster_rows AS MATERIALIZED (
      SELECT to_jsonb(r) - '__roster_order' AS payload, r.__roster_order
      FROM (SELECT roster_source.*, row_number() OVER () AS __roster_order FROM (${sql}) roster_source LIMIT ${CREDENTIAL_ROSTER_MAX_ROWS + 1}) r
    ), roster_budget AS (
      SELECT count(*) AS count, COALESCE(sum(octet_length(payload::text)::bigint), 0) + 2 + GREATEST(count(*) - 1, 0) AS bytes FROM roster_rows
    ) SELECT count::text AS row_count, bytes::text AS decoded_bytes, (6 * bytes)::text AS escaped_bytes,
      CASE WHEN count <= ${CREDENTIAL_ROSTER_MAX_ROWS} AND bytes <= ${CREDENTIAL_ROSTER_DECODED_BYTES} AND 6 * bytes <= ${CREDENTIAL_ROSTER_ESCAPED_BYTES}
        THEN COALESCE((SELECT json_agg(payload ORDER BY __roster_order) FROM roster_rows), '[]'::json)
        ELSE NULL END AS payload FROM roster_budget`, args)
    assertPrincipal()
    const row = result.rows[0]
    const count = Number(row?.row_count)
    const bytes = Number(row?.decoded_bytes)
    const escaped = Number(row?.escaped_bytes)
    const actualDecoded = Buffer.byteLength(JSON.stringify(row?.payload))
    const actualEscaped = Buffer.byteLength(JSON.stringify(JSON.stringify(row?.payload)))
    if (result.rows.length !== 1 || !Number.isSafeInteger(count) || count < 0 || count > CREDENTIAL_ROSTER_MAX_ROWS ||
      !Number.isSafeInteger(bytes) || bytes < 2 || bytes > CREDENTIAL_ROSTER_DECODED_BYTES ||
      !Number.isSafeInteger(escaped) || escaped !== 6 * bytes || escaped > CREDENTIAL_ROSTER_ESCAPED_BYTES ||
      !Array.isArray(row.payload) || row.payload.length !== count ||
      actualDecoded > CREDENTIAL_ROSTER_DECODED_BYTES || actualDecoded > bytes || actualEscaped > CREDENTIAL_ROSTER_ESCAPED_BYTES) deny()
    return row.payload as T[]
  } catch (error) {
    assertPrincipal()
    if (error instanceof CoreAuthError) throw error
    // Includes missing DDL, timeout and malformed packets. No SQL/route leakage
    // and no retry or legacy-reader downgrade.
    throw new CoreAuthError('policy_denied')
  }
}
