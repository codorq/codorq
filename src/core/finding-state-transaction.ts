import type pg from 'pg'
import type { SqliteHandle } from '../db/adapter.js'
import { assertOutsidePostgresTransaction, currentPostgresTransactionQuery, withPostgresTransactionClient } from '../db/postgres-transaction-context.js'

// A generation is represented as decimal text so PostgreSQL BIGINT values never
// pass through a lossy JavaScript number. It is meaningful only while the task
// row and its findings are protected by the same transaction.
export type FindingGeneration = string

export function withFindingStateSqlite<T>(
  db: SqliteHandle,
  taskId: string,
  operation: (db: SqliteHandle, generation: FindingGeneration, advance: () => void) => T
): T {
  // An outer deferred transaction may already have read an obsolete finding set.
  // Require the caller to own the write transaction from its beginning instead.
  if (db.inTransaction) throw new Error('finding_state_nested_transaction_refused')
  // Reject declared async callbacks before invoking them: detecting only the
  // returned promise is too late to stop the callback's continuation.
  if (operation.constructor.name === 'AsyncFunction') throw new Error('finding_state_async_sqlite_operation_refused')
  return db.transaction(() => {
    const row = db.prepare('SELECT CAST(finding_generation AS TEXT) AS generation FROM tasks WHERE id = ?')
      .get(taskId) as { generation: string } | undefined
    if (!row) throw new Error(`Task not found: ${taskId}`)
    let active = true
    let value: T
    try {
      value = operation(db, row.generation, () => {
        if (!active) throw new Error('finding_state_transaction_closed')
        const result = db.prepare("UPDATE tasks SET finding_generation = finding_generation + 1 WHERE id = ? AND typeof(finding_generation) = 'integer' AND finding_generation >= 0 AND finding_generation < 9223372036854775807").run(taskId)
        if (result.changes !== 1) throw new Error(`finding_state_generation_advance_refused: ${taskId}`)
      })
    } finally {
      active = false
    }
    if (value !== null && (typeof value === 'object' || typeof value === 'function') &&
      typeof (value as { then?: unknown }).then === 'function') {
      throw new Error('finding_state_async_sqlite_operation_refused')
    }
    return value
  }).immediate()
}

export async function withFindingStatePostgres<T>(
  pool: pg.Pool,
  taskId: string,
  operation: (client: pg.PoolClient, generation: FindingGeneration, advance: () => Promise<void>) => Promise<T>
): Promise<T> {
  // A nested savepoint is not a committed boundary for post-commit effects.
  assertOutsidePostgresTransaction()
  const client = await pool.connect()
  let discardClient = false
  try {
    await client.query('BEGIN')
    const result = await client.query<{ generation: string }>(
      'SELECT finding_generation::text AS generation FROM tasks WHERE id = $1 FOR UPDATE', [taskId]
    )
    const row = result.rows[0]
    if (!row) throw new Error(`Task not found: ${taskId}`)
    const value = await withPostgresTransactionClient(pool, client, async () => {
      // All operation queries, including those made through adapter callbacks,
      // participate in the same tracked transaction and cannot outlive it.
      const scopedClient = new Proxy(client, {
        get(target, key) {
          if (key === 'query') return currentPostgresTransactionQuery()
          if (key === 'release') return () => { throw new Error('finding_state_client_release_refused') }
          return Reflect.get(target, key, target)
        }
      })
      return operation(scopedClient, row.generation, async () => {
        const updated = await scopedClient.query('UPDATE tasks SET finding_generation = finding_generation + 1 WHERE id = $1 AND finding_generation >= 0 AND finding_generation < 9223372036854775807', [taskId])
        if (updated.rowCount !== 1) throw new Error(`finding_state_generation_advance_refused: ${taskId}`)
      })
    })
    await client.query('COMMIT')
    return value
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      discardClient = true
    }
    throw error
  } finally {
    client.release(discardClient)
  }
}
