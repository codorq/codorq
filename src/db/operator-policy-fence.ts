import type pg from 'pg'

// Holds may be inserted before any matching row exists, and group membership
// changes their scope. Row locks alone cannot fence these policy phantoms.
// All readers share this transaction lock; only operator policy changes exclude
// them. Acquire it before group/workspace/agent row locks, never across IPC.
const POLICY_LOCK = [1129271877, 1213156420]

export async function lockOperatorPolicy(query: pg.PoolClient['query'], mode: 'read' | 'write'): Promise<void> {
  const fn = mode === 'read' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock'
  await query(`SELECT ${fn}($1::integer, $2::integer)`, POLICY_LOCK)
}

export async function withOperatorPolicyFence<T>(pool: pg.Pool, operation: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let failed = false
  try {
    await client.query('BEGIN')
    await lockOperatorPolicy(client.query.bind(client) as pg.PoolClient['query'], 'write')
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { failed = true }
    throw error
  } finally {
    client.release(failed)
  }
}
