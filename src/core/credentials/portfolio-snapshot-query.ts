import { currentPostgresTransactionQuery } from '../../db/postgres-transaction-context.js'
import { currentCorePrincipal } from './execution-context.js'
import { CoreAuthError } from './types.js'

// Closed portfolio-only budget. No configurable SQL, user knob or generic
// boundedCorePostgresRows budget change is exposed through the tool surface.
export const PORTFOLIO_SNAPSHOT_DECODED_BYTES = 1024 * 1024
export const PORTFOLIO_SNAPSHOT_ESCAPED_BYTES = 6 * 1024 * 1024
const TIMEOUT_MS = 1000

export async function queryCredentialPortfolioSnapshot<T>(sql: string, args: unknown[]): Promise<T> {
  const principal = currentCorePrincipal()
  if (!principal) throw new CoreAuthError('authentication_required')
  const assertPrincipal = () => {
    if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  }
  try {
    const query = currentPostgresTransactionQuery()
    const timeout = await query(`SELECT set_config('statement_timeout',
      (CASE WHEN setting::bigint = 0 THEN ${TIMEOUT_MS} ELSE LEAST(setting::bigint, ${TIMEOUT_MS}) END)::text || 'ms', true) AS configured,
      (CASE WHEN setting::bigint = 0 THEN ${TIMEOUT_MS} ELSE LEAST(setting::bigint, ${TIMEOUT_MS}) END)::text AS configured_ms
      FROM pg_settings WHERE name = 'statement_timeout'`)
    assertPrincipal()
    const milliseconds = Number(timeout.rows[0]?.configured_ms)
    if (timeout.rows.length !== 1 || !Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > TIMEOUT_MS) throw new CoreAuthError('policy_denied')
    // Two rows are sufficient to reject a violated singleton contract. The
    // complete universe lives inside that one statement's JSON snapshot.
    const result = await query(`WITH portfolio_source AS MATERIALIZED (${sql}),
      portfolio_rows AS MATERIALIZED (SELECT to_jsonb(s) AS payload FROM portfolio_source s LIMIT 2),
      portfolio_budget AS (
        SELECT count(*) AS count, COALESCE(sum(octet_length(payload::text)::bigint), 0) AS bytes FROM portfolio_rows
      ) SELECT count::text AS row_count, bytes::text AS decoded_bytes, (6 * bytes)::text AS escaped_bytes,
        CASE WHEN count = 1 AND bytes <= ${PORTFOLIO_SNAPSHOT_DECODED_BYTES} AND 6 * bytes <= ${PORTFOLIO_SNAPSHOT_ESCAPED_BYTES}
          THEN (SELECT payload FROM portfolio_rows LIMIT 1) ELSE NULL END AS payload FROM portfolio_budget`, args)
    assertPrincipal()
    const row = result.rows[0]
    const bytes = Number(row?.decoded_bytes)
    const escaped = Number(row?.escaped_bytes)
    if (result.rows.length !== 1 || row?.row_count !== '1' || !Number.isSafeInteger(bytes) || bytes < 0 ||
      bytes > PORTFOLIO_SNAPSHOT_DECODED_BYTES || !Number.isSafeInteger(escaped) || escaped !== 6 * bytes ||
      escaped > PORTFOLIO_SNAPSHOT_ESCAPED_BYTES || row.payload === null || typeof row.payload !== 'object' ||
      Array.isArray(row.payload) || Buffer.byteLength(JSON.stringify(row.payload)) > PORTFOLIO_SNAPSHOT_DECODED_BYTES) throw new CoreAuthError('policy_denied')
    return row.payload as T
  } catch (error) {
    assertPrincipal()
    if (error instanceof CoreAuthError) throw error
    // Includes query timeout and malformed/missing result: never expose raw SQL
    // or let a PostgreSQL/decoder exception downgrade to a legacy reader.
    throw new CoreAuthError('policy_denied')
  }
}
